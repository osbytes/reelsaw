// Speaches (local speech-to-text: faster-whisper behind the OpenAI audio API), installed only when an admin asks for it
// in Settings → Models (the server's ai/local-host.ts). `uv` (one pinned binary) installs Python 3.12 and Speaches'
// own lockfile into the profile, so nothing touches the system Python. Everything lives in <profile>/speaches.
import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { paths } from "./paths.js";

// uv: Speaches' pyproject requires ~=0.8.14, so the newest 0.8 release; the sha256 is the release's own `<asset>.sha256`
const UV_VERSION = "0.8.24";
const UV_ASSETS: Record<string, { file: string; sha256: string }> = {
  "win32-x64": { file: "uv-x86_64-pc-windows-msvc.zip", sha256: "5055be7909a844f703c54e8846d14ab676c34be6ea0d969ee74c5747feaedda0" },
  "darwin-arm64": { file: "uv-aarch64-apple-darwin.tar.gz", sha256: "5f0d9d14b17ba3f0af4602a7a5a2e4faececf0a9463736cf8e6269c49569b2fa" },
  "darwin-x64": { file: "uv-x86_64-apple-darwin.tar.gz", sha256: "b75ccf924654ad168efac2ec6934704b3d6b9cbff1650b35e17fa3d26d2bea1f" },
  "linux-x64": { file: "uv-x86_64-unknown-linux-gnu.tar.gz", sha256: "db8179fffd97b7557b9a519bae82eaa4f499b02ef546f738a35e74e26c47e6b7" },
  "linux-arm64": { file: "uv-aarch64-unknown-linux-gnu.tar.gz", sha256: "9526f8b0eddd13f5162c18df5ecf35c21e4f96567d21849750356b60121882df" },
};
// Speaches has no PyPI release: its source at the v0.9.0-rc.3 tag, whose uv.lock pins every Python package
const SPEACHES = {
  tag: "v0.9.0-rc.3",
  commit: "24f209c90218187747a9205f0b84bc06b42ce775",
  sha256: "bf4f7ffe9d68f501b07fe265eee04ca9fe36f7f314101023a0566dee0edf6702",
};

const root = () => path.join(paths.userData(), "speaches");
const dirs = () => ({
  uv: path.join(root(), `uv-${UV_VERSION}`), // a re-pin downloads its own
  src: path.join(root(), "src"),
  venv: path.join(root(), "venv"),
  python: path.join(root(), "python"),
  cache: path.join(root(), "cache"),
  hf: path.join(root(), "huggingface"),
  marker: path.join(root(), "installed.json"),
});
// Windows' own bsdtar (zip and tar.gz alike): a GNU tar earlier on PATH (Git for Windows) reads "C:" as a remote host
const TAR = process.platform === "win32" ? path.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "tar.exe") : "tar";
const exe = (name: string) => (process.platform === "win32" ? `${name}.exe` : name);
const venvPython = () => path.join(dirs().venv, process.platform === "win32" ? "Scripts/python.exe" : "bin/python");

/** Installed, and from the source this app pins (a newer app re-installs) */
export function speachesInstalled(): boolean {
  const d = dirs();
  if (!existsSync(d.marker) || !existsSync(venvPython())) return false;
  return (JSON.parse(readFileSync(d.marker, "utf8")) as { commit?: string }).commit === SPEACHES.commit;
}

export async function installSpeaches(step: (text: string) => void): Promise<void> {
  const d = dirs();
  const asset = UV_ASSETS[`${process.platform}-${process.arch}`];
  if (!asset) throw new Error(`local transcription is not available for ${process.platform}-${process.arch}`);
  mkdirSync(root(), { recursive: true });
  rmSync(d.marker, { force: true });

  const uv = path.join(d.uv, exe("uv"));
  if (!existsSync(uv)) {
    step("downloading the Python installer (uv)");
    const archive = path.join(root(), asset.file);
    await download(`https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/${asset.file}`, archive, asset.sha256);
    rmSync(d.uv, { recursive: true, force: true });
    mkdirSync(d.uv, { recursive: true });
    // the Windows zip holds uv.exe at its root; the tarballs hold one uv-<target>/ folder
    await run(TAR, ["-xf", archive, "-C", d.uv, ...(asset.file.endsWith(".zip") ? [] : ["--strip-components=1"])]);
    rmSync(archive, { force: true });
  }

  step("downloading Speaches");
  const tarball = path.join(root(), "speaches.tar.gz");
  await download(`https://codeload.github.com/speaches-ai/speaches/tar.gz/${SPEACHES.commit}`, tarball, SPEACHES.sha256);
  rmSync(d.src, { recursive: true, force: true });
  mkdirSync(d.src, { recursive: true });
  await run(TAR, ["-xzf", tarball, "-C", d.src, "--strip-components=1"]);
  rmSync(tarball, { force: true });

  step("installing Python and Speaches (about 1 GB, once)");
  await run(uv, ["sync", "--frozen", "--no-dev", "--compile-bytecode", "--python", "3.12"], {
    cwd: d.src,
    env: uvEnv(),
    // uv reports each package it fetches on stderr: the last line is the step
    onLine: (line) => {
      const m = /^\s*(Downloading|Downloaded|Installed|Prepared|Resolved)\b.*/.exec(line);
      if (m) step(m[0].trim());
    },
  });
  writeFileSync(d.marker, JSON.stringify({ commit: SPEACHES.commit, tag: SPEACHES.tag, uv: UV_VERSION, at: new Date().toISOString() }));
}

function uvEnv(): NodeJS.ProcessEnv {
  const d = dirs();
  return {
    ...process.env,
    UV_PYTHON_INSTALL_DIR: d.python,
    UV_PYTHON_PREFERENCE: "only-managed", // never a Python the person installed
    UV_PROJECT_ENVIRONMENT: d.venv,
    UV_CACHE_DIR: d.cache,
    UV_NO_PROGRESS: "1",
  };
}

export type Speaches = { url: string; stop: () => void };

/** `onExit` hears an exit after it answered and before `stop()`: a crash */
export async function startSpeaches(port: number, log: (line: string) => void, onExit: (code: number | null) => void): Promise<Speaches> {
  const d = dirs();
  // Speaches lists models by scanning the cache and fails while it does not exist (its image creates it the same way)
  mkdirSync(path.join(d.hf, "hub"), { recursive: true });
  const child: ChildProcess = spawn(venvPython(), ["-m", "uvicorn", "--factory", "speaches.main:create_app", "--host", "127.0.0.1", "--port", String(port)], {
    cwd: d.src,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      HF_HOME: d.hf,
      // the CPU build: CTranslate2 picks CUDA whenever an NVIDIA driver is present, then crashes without cuDNN,
      // which this install does not carry; int8 is its fast CPU path
      WHISPER__INFERENCE_DEVICE: "cpu",
      WHISPER__COMPUTE_TYPE: "int8",
      // the same opt-outs as Speaches' own image
      HF_HUB_ENABLE_HF_TRANSFER: "0",
      DO_NOT_TRACK: "1",
      GRADIO_ANALYTICS_ENABLED: "False",
      DISABLE_TELEMETRY: "1",
      HF_HUB_DISABLE_TELEMETRY: "1",
    },
  });
  const lines = (chunk: Buffer) => {
    for (const l of chunk.toString("utf8").split("\n")) if (l.trim()) log(`[speaches] ${l.trim()}`);
  };
  child.stdout?.on("data", lines);
  child.stderr?.on("data", lines);
  const url = `http://127.0.0.1:${port}`;
  const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
  const until = Date.now() + 120_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`Speaches stopped while starting (exit ${child.exitCode})`);
    if (
      await fetch(`${url}/health`).then(
        (r) => r.ok,
        () => false,
      )
    )
      break;
    if (Date.now() > until) {
      child.kill();
      throw new Error("Speaches did not answer within 120 s");
    }
    await Promise.race([exited, new Promise((r) => setTimeout(r, 500))]);
  }
  let stopping = false;
  child.once("exit", (code) => stopping || onExit(code));
  return {
    url: `${url}/v1`,
    stop: () => {
      stopping = true;
      child.kill();
    },
  };
}

/** Download to `file`, checking the sha256 on the way; a mismatch deletes the file and fails */
async function download(url: string, file: string, sha256: string) {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok || !res.body) throw new Error(`download failed: ${url} (HTTP ${res.status})`);
  const hash = createHash("sha256");
  const tap = new Transform({
    transform(chunk: Buffer, _enc, done) {
      hash.update(chunk);
      done(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream), tap, createWriteStream(file));
  const got = hash.digest("hex");
  if (got !== sha256) {
    rmSync(file, { force: true });
    throw new Error(`checksum mismatch for ${url}: expected ${sha256}, got ${got}`);
  }
}

function run(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; onLine?: (line: string) => void } = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const tail: string[] = [];
    const onData = (chunk: Buffer) => {
      for (const l of chunk.toString("utf8").split(/\r?\n/)) {
        if (!l.trim()) continue;
        tail.push(l);
        if (tail.length > 20) tail.shift();
        opts.onLine?.(l);
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("error", reject);
    child.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${path.basename(cmd)} ${args[0]} failed (exit ${code}):\n${tail.join("\n")}`))));
  });
}
