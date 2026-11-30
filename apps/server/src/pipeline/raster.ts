/**
 * SVG rasterising with resvg compiled to WebAssembly, so an SVG logo works the same on a dev Mac and
 * in the Docker image on either architecture (the native build ships one binary per platform, and a
 * multi-arch image built on one host only gets that host's). ffprobe cannot size an SVG reliably, so
 * the size comes from here too. The module initialises the wasm once at import (top-level await), so
 * every function below stays synchronous.
 *
 * An uploaded SVG is untrusted, and drawing one can cost without bound for its size (a few `<use>` that each repeat
 * the last one ten times make billions of shapes from a kilobyte). The app and the workers therefore never call
 * these in their own process: `svgSizeBounded` / `rasterizeSvgBounded` run them in a child process that is killed after
 * SVG_WORK_TIMEOUT_MS. The synchronous ones are for that child (svg-worker.ts) and tests.
 */
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Resvg, initWasm } from "@resvg/resvg-wasm";

await initWasm(await readFile(createRequire(import.meta.url).resolve("@resvg/resvg-wasm/index_bg.wasm")));

/** Used when an SVG declares no size and has nothing drawable to measure. */
export const SVG_FALLBACK_PX = 1024;

const options = { font: { loadSystemFonts: false } } as const;

/** Intrinsic size of an SVG (width/height, else viewBox, else its content); null when it cannot be parsed. */
export function svgSize(svg: Buffer | string): { width: number; height: number } | null {
  try {
    const r = new Resvg(svg, options);
    const ok = (n: number) => Number.isFinite(n) && n >= 1;
    return ok(r.width) && ok(r.height) ? { width: Math.round(r.width), height: Math.round(r.height) } : { width: SVG_FALLBACK_PX, height: SVG_FALLBACK_PX };
  } catch {
    return null;
  }
}

/**
 * True when an SVG pulls in another file (an `<image>`, `<use>` or `<feImage>` whose href is not `#id` or an
 * embedded `data:` URI). Uploads are untrusted, so such a file is refused rather than letting the renderer open paths.
 */
export function svgHasExternalRefs(svg: Buffer | string): boolean {
  const text = typeof svg === "string" ? svg : svg.toString("utf8");
  for (const tag of text.matchAll(/<(?:image|use|feImage)\b[^>]*>/gi)) {
    for (const href of tag[0].matchAll(/href\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
      const v = (href[1] ?? href[2] ?? "").trim();
      if (v && !v.startsWith("#") && !/^data:/i.test(v)) return true;
    }
  }
  return false;
}

const MAX_RASTER_PX = 8192;

/**
 * PNG bytes of an SVG scaled to `widthPx` wide (height follows the aspect ratio); the background stays
 * transparent. A very tall drawing is capped at 8192 px high instead, so one file cannot ask for gigabytes.
 */
export function rasterizeSvg(svg: Buffer | string, widthPx: number): Buffer {
  const size = svgSize(svg);
  if (!size) throw new Error("This SVG could not be read.");
  if (svgHasExternalRefs(svg)) throw new Error("This SVG links to other files.");
  const tooTall = (widthPx * size.height) / size.width > MAX_RASTER_PX;
  const r = new Resvg(svg, { ...options, fitTo: tooTall ? { mode: "height", value: MAX_RASTER_PX } : { mode: "width", value: widthPx } });
  return Buffer.from(r.render().asPng());
}

/** How long one SVG may take to read or draw before it is refused as too complex. */
const SVG_WORK_TIMEOUT_MS = 10_000;

/** An SVG that did not finish reading or drawing in time: refused, not retried. */
export class SvgTooComplexError extends Error {
  constructor() {
    super("This SVG is too complex to draw. Simplify it, or export it as a PNG.");
    this.name = "SvgTooComplexError";
  }
}

type SvgWorkRequest = { op: "size"; svg: Uint8Array } | { op: "raster"; svg: Uint8Array; widthPx: number };
type SvgWorkReply = { ok: true; value: unknown } | { ok: false; error: string };

/** The child's side (svg-worker.ts): answer the one request the parent sends, then exit. */
export function serveSvgWork(): void {
  process.once("message", (req: SvgWorkRequest) => {
    let reply: SvgWorkReply;
    try {
      const svg = Buffer.from(req.svg);
      reply = { ok: true, value: req.op === "size" ? svgSize(svg) : new Uint8Array(rasterizeSvg(svg, req.widthPx)) };
    } catch (err) {
      reply = { ok: false, error: (err as Error).message };
    }
    process.send?.(reply, () => process.exit(0));
  });
}

/**
 * svg-worker's file. From source (tsx) it is the .ts beside this one, run with tsx; tsc keeps the tree
 * (dist/pipeline/); the bundle puts entries at its root and shared code in chunks/ (scripts/bundle.mjs), so a chunk
 * looks one level up.
 */
function workerFile(): { path: string; execArgv: string[] } {
  const here = new URL(import.meta.url);
  if (here.pathname.endsWith(".ts")) return { path: fileURLToPath(new URL("./svg-worker.ts", here)), execArgv: ["--import", "tsx"] };
  const dir = new URL(".", here);
  return { path: fileURLToPath(dir.pathname.endsWith("/chunks/") ? new URL("../svg-worker.js", dir) : new URL("./svg-worker.js", dir)), execArgv: [] };
}

/**
 * One request in a child process, killed at `timeoutMs`. A process rather than a worker thread: ending a thread
 * while resvg's WebAssembly runs can abort the whole Node process, and a killed process also gives back every byte
 * the drawing took.
 */
function runSvgWork<T>(req: SvgWorkRequest, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const file = workerFile();
    const child = fork(file.path, [], { execArgv: file.execArgv, serialization: "advanced", stdio: ["ignore", "ignore", "pipe", "ipc"] });
    let stderr = "";
    child.stderr?.on("data", (d: Buffer) => {
      if (stderr.length < 4096) stderr += d.toString();
    });
    let settled = false;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child.exitCode === null) child.kill("SIGKILL");
      fn();
    };
    const timer = setTimeout(() => settle(() => reject(new SvgTooComplexError())), timeoutMs);
    child.once("message", (m: SvgWorkReply) => settle(() => (m.ok ? resolve(m.value as T) : reject(new Error(m.error)))));
    child.once("error", (err) => settle(() => reject(err)));
    child.once("exit", (code, signal) =>
      settle(() => reject(new Error(`the SVG worker stopped (${signal ?? `exit ${code}`})${stderr ? `: ${stderr.trim().slice(0, 500)}` : ""}`))),
    );
    child.send(req);
  });
}

/** svgSize in a child process, bounded by `timeoutMs` (SvgTooComplexError past it). */
export function svgSizeBounded(svg: Buffer, timeoutMs = SVG_WORK_TIMEOUT_MS): Promise<{ width: number; height: number } | null> {
  return runSvgWork({ op: "size", svg }, timeoutMs);
}

/** rasterizeSvg in a child process, bounded by `timeoutMs` (SvgTooComplexError past it). */
export async function rasterizeSvgBounded(svg: Buffer, widthPx: number, timeoutMs = SVG_WORK_TIMEOUT_MS): Promise<Buffer> {
  return Buffer.from(await runSvgWork<Uint8Array>({ op: "raster", svg, widthPx }, timeoutMs));
}
