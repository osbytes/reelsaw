/**
 * A/B preview of one disfluency cut: the audio around a transcript flag, as recorded and with the
 * flagged span removed using the renderer's 20 ms equal-power crossfade. Built on demand when the
 * user listens; nothing is precomputed during refine.
 *
 * Cut boundaries, best first:
 *   render     – what the last render of a clip containing the flag actually cut (exact)
 *   search     – the production cut search (`refineCuts`) run on just this window (exact, a few seconds)
 *   timestamps – raw word timestamps from the transcript (approximate, may clip a word edge)
 */
import { languageForModel } from "../ai/spoken-languages.js";
import { spawn } from "node:child_process";
import { CommandError, decodeThreadArgs } from "../media.js";
import { and, eq, isNull } from "drizzle-orm";
import { schema } from "../db/index.js";
import type { Services } from "../services.js";
import { refineCuts } from "./audiocuts.js";
import { hasSplitPieces, toWords } from "./transcript.js";
import { LRUCache } from "lru-cache";

export type CutSource = "render" | "search" | "timestamps";
export interface CutPreviewPlan {
  flagId: string;
  heard: string;
  /** absolute source seconds */
  flag: { start: number; end: number };
  cut: { start: number; end: number };
  source: CutSource;
  /** the search or the last render refused this cut: why */
  refused?: string | undefined;
}

const XF = 0.02;
/** How far a requested cut may reach past its flag: search and render boundaries move a word edge, not more. */
export const MAX_CUT_SLACK_SEC = 2;
/** Longest stretch of audio one preview encodes; a flag this long is not a disfluency to listen to. */
export const MAX_PREVIEW_SEC = 60;
/** Longest flag the exact search (ASR calls) runs on. */
const MAX_SEARCH_FLAG_SEC = 20;
const searchCache = new Map<string, { cut?: { start: number; end: number }; refused?: string }>();
/** encoded previews, bounded by bytes: a few seconds of 128k MP3 each */
const audioCache = new LRUCache<string, Buffer>({ maxSize: 32 * 1024 * 1024, sizeCalculation: (b) => Math.max(1, b.length) });
const remember = <V>(m: Map<string, V>, k: string, v: V, max: number) => {
  m.set(k, v);
  if (m.size > max) m.delete(m.keys().next().value!);
  return v;
};
/** one decoder thread per preview, counted against the host's cores like every other ffmpeg pass */
const PREVIEW_CPU = { min: 1, max: 1 };

/**
 * The source window a preview encodes, absolute seconds: the flag (and the cut, held to within MAX_CUT_SLACK_SEC of
 * it) with `pad` (0.5-10 s) either side. Null when that is longer than MAX_PREVIEW_SEC. The cut comes from the query
 * string, so before this a cut of 0..duration encoded the whole source.
 */
export function previewWindow(
  flag: { start: number; end: number },
  pad: number,
  cut: { start: number; end: number } | undefined,
  durationSec: number | null | undefined,
): { ws: number; we: number; cut: { start: number; end: number } | undefined } | null {
  const p = Math.max(0.5, Math.min(10, Number.isFinite(pad) ? pad : 2));
  let held: { start: number; end: number } | undefined;
  if (cut) {
    const start = Math.max(cut.start, flag.start - MAX_CUT_SLACK_SEC);
    const end = Math.min(cut.end, flag.end + MAX_CUT_SLACK_SEC);
    if (end > start) held = { start, end };
  }
  const ws = Math.max(0, Math.min(flag.start, held?.start ?? flag.start) - p);
  const we = Math.min(durationSec ?? Infinity, Math.max(flag.end, held?.end ?? flag.end) + p);
  if (!(we > ws) || we - ws > MAX_PREVIEW_SEC) return null;
  return { ws, we, cut: held };
}

function ffmpeg(bin: string, args: string[], signal?: AbortSignal): Promise<Buffer> {
  const out: Buffer[] = [];
  let err = "";
  return new Promise((resolve, reject) => {
    // audio windows and single frames: one decoder thread (decodeThreadArgs)
    const p = spawn(bin, ["-hide_banner", "-loglevel", "error", "-nostdin", ...decodeThreadArgs(1), ...args], { signal, stdio: ["ignore", "pipe", "pipe"] });
    p.stdout.on("data", (d: Buffer) => out.push(d));
    p.stderr.on("data", (d: Buffer) => (err += d.toString()));
    p.on("error", reject);
    p.on("close", (code, sig) => (code === 0 ? resolve(Buffer.concat(out)) : reject(new CommandError(bin, code, err, sig))));
  });
}

async function load(svc: Services, userId: string, projectId: string, flagId: string) {
  const db = svc.database.db;
  const project = await db.query.projects.findFirst({
    where: and(eq(schema.projects.id, projectId), eq(schema.projects.userId, userId), isNull(schema.projects.deletedAt)),
  });
  if (!project?.sourceKey) return null;
  const transcript = await db.query.transcripts.findFirst({ where: eq(schema.transcripts.projectId, projectId) });
  const flag = transcript?.flags?.find((f) => f.id === flagId);
  if (!transcript || !flag || flag.kind !== "disfluency") return null;
  const loc = await svc.storage.resolve(project.sourceKey);
  return { project, transcript, flag, input: "url" in loc ? loc.url : loc.file };
}

export async function planCutPreview(
  svc: Services,
  userId: string,
  projectId: string,
  flagId: string,
  opts: { exact?: boolean; signal?: AbortSignal } = {},
): Promise<CutPreviewPlan | null> {
  const ctx = await load(svc, userId, projectId, flagId);
  if (!ctx) return null;
  const { flag, transcript, input, project } = ctx;
  const base = { flagId, heard: flag.heard, flag: { start: flag.start, end: flag.end } };

  // 1. the last render's verified boundaries
  const clips = await svc.database.db.query.clips.findMany({
    where: eq(schema.clips.projectId, projectId),
    columns: { diagnostics: true, startSec: true, endSec: true },
  });
  for (const c of clips) {
    const d = c.diagnostics;
    if (!d || flag.start < c.startSec || flag.end > c.endSec) continue;
    const hit = d.cuts.applied.find((a) => a.start < flag.end + 0.15 && a.end > flag.start - 0.15);
    if (hit) return { ...base, cut: { start: hit.start, end: hit.end }, source: "render" };
    const sk = d.cuts.skipped.find((s) => Math.abs(s.start - flag.start) < 0.2);
    if (sk && !opts.exact) return { ...base, cut: { start: flag.start, end: flag.end }, source: "timestamps", refused: sk.reason };
  }

  // 2. the production cut search on this window, on request (ASR calls; cached)
  if (opts.exact && flag.end - flag.start > MAX_SEARCH_FLAG_SEC)
    return {
      ...base,
      cut: { start: flag.start, end: flag.end },
      source: "timestamps",
      refused: `This cut is longer than ${MAX_SEARCH_FLAG_SEC} s, so the preview does not search it. The render still does.`,
    };
  if (opts.exact) {
    const key = `${projectId}:${flagId}:${flag.start}:${flag.end}`;
    let r = searchCache.get(key);
    if (!r) {
      // the full search can take minutes on hard spots (whisper fallback); a preview gets 30 s
      const budget = AbortSignal.timeout(30_000);
      const signal = opts.signal ? AbortSignal.any([opts.signal, budget]) : budget;
      const ws = Math.max(0, flag.start - 3);
      const we = Math.min(project.durationSec ?? flag.end + 3, flag.end + 3);
      const stored = transcript.rawWords ?? transcript.words;
      const joinPieces = !hasSplitPieces(stored);
      const words = stored.filter((w) => w.end > ws && w.start < we).map((w) => ({ text: w.text, start: w.start - ws, end: w.end - ws }));
      const modelId = svc.models.get().align;
      const alignLanguage = await languageForModel(svc, modelId, transcript.language);
      const res = await svc.resources
        .withCpu({ kind: "cut-preview", cpu: PREVIEW_CPU, ids: { projectId } }, () =>
          refineCuts(
            {
              ffmpegPath: svc.config.FFMPEG_PATH,
              signal,
              language: transcript.language,
              log: svc.log.child({ module: "cut-preview" }),
              ...(svc.aligner ? { align: (pcm: Float32Array, ws2: string[]) => svc.aligner!.align(pcm, ws2) } : {}),
              transcribe: async (audio) =>
                toWords((await svc.asr.transcribe(audio, { modelId, signal, language: alignLanguage })).segments, {
                  language: transcript.language,
                  joinPieces,
                }),
            },
            input,
            ws,
            we - ws,
            [{ start: flag.start - ws, end: flag.end - ws, ...(flag.subkind === "manual" ? { manual: true } : {}) }],
            words,
          ),
        )
        .catch((err) => {
          if (budget.aborted && !opts.signal?.aborted)
            return {
              cuts: [],
              skipped: [{ range: { start: 0, end: 0 }, reason: "No clean cut found within 30 s. The full render search may still find one." }],
            };
          throw err;
        });
      const c = res.cuts[0];
      r = remember(
        searchCache,
        key,
        c
          ? { cut: { start: Number((c.start + ws).toFixed(3)), end: Number((c.end + ws).toFixed(3)) } }
          : { refused: res.skipped[0]?.reason ?? "no clean cut found" },
        500,
      );
    }
    if (r.cut) return { ...base, cut: r.cut, source: "search" };
    return { ...base, cut: { start: flag.start, end: flag.end }, source: "timestamps", refused: r.refused };
  }

  // 3. raw word timestamps
  return { ...base, cut: { start: flag.start, end: flag.end }, source: "timestamps" };
}

/**
 * MP3 of [flag − pad, flag + pad], optionally with `cut` removed (absolute seconds; previewWindow). Null when there
 * is no such flag; "too-long" when the window would exceed MAX_PREVIEW_SEC.
 */
export async function cutPreviewAudio(
  svc: Services,
  userId: string,
  projectId: string,
  flagId: string,
  opts: { pad: number; cut?: { start: number; end: number } | undefined; signal?: AbortSignal },
): Promise<Buffer | "too-long" | null> {
  const ctx = await load(svc, userId, projectId, flagId);
  if (!ctx) return null;
  const { flag, input, project } = ctx;
  const win = previewWindow(flag, opts.pad, opts.cut, project.durationSec);
  if (!win) return "too-long";
  const { ws, we, cut } = win;
  const key = `${projectId}:${flagId}:${ws.toFixed(3)}:${we.toFixed(3)}:${cut ? `${cut.start}-${cut.end}` : "orig"}`;
  const hit = audioCache.get(key);
  if (hit) return hit;
  const args = ["-ss", ws.toFixed(3), "-t", (we - ws).toFixed(3), "-i", input, "-vn"];
  if (cut) {
    // same seam as the renderer: first piece runs XF past the cut so the crossfade consumes it
    const a = Math.max(0, cut.start - ws);
    const b = Math.max(a, cut.end - ws);
    args.push(
      "-filter_complex",
      `[0:a]atrim=end=${(a + XF).toFixed(3)},asetpts=PTS-STARTPTS[a];[0:a]atrim=start=${b.toFixed(3)},asetpts=PTS-STARTPTS[b];[a][b]acrossfade=d=${XF}:c1=tri:c2=tri[o]`,
      "-map",
      "[o]",
    );
  }
  args.push("-ac", "1", "-ar", "44100", "-b:a", "128k", "-f", "mp3", "pipe:1");
  const buf = await svc.resources.withCpu({ kind: "cut-preview", cpu: PREVIEW_CPU, ids: { projectId, userId } }, () =>
    ffmpeg(svc.config.FFMPEG_PATH, args, opts.signal),
  );
  audioCache.set(key, buf);
  return buf;
}
