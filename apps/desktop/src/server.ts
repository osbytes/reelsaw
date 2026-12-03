// The Reelsaw server (the same bundle the Docker image runs) as a child process on Electron's own Node
// (ELECTRON_RUN_AS_NODE): no separate Node install. Stopping it goes over IPC so running renders finish first.
import { type ChildProcess, fork } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import { paths, tool } from "./paths.js";

export type Server = { url: string; child: ChildProcess; stop: () => Promise<void>; send: (msg: unknown) => void };

export async function startServer(opts: {
  port: number;
  databaseUrl: string;
  authSecret: string;
  modelEnv: Record<string, string>;
  log: (line: string) => void;
  /** the server asks for a local model server (its ai/local-host.ts) */
  onSetupRequest: (server: string) => void;
}): Promise<Server> {
  const url = `http://127.0.0.1:${opts.port}`;
  const dataDir = path.join(paths.userData(), "data");
  const child = fork(paths.serverEntry, [], {
    cwd: paths.serverDir, // the model paths default to ./models under it
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      NODE_ENV: "production",
      HOST: "127.0.0.1",
      PORT: String(opts.port),
      APP_URL: url,
      DATABASE_URL: opts.databaseUrl,
      BETTER_AUTH_SECRET: opts.authSecret,
      DATA_DIR: dataDir,
      WEB_DIST: paths.webDist,
      LOG_FILE: path.join(dataDir, "logs/reelsaw.log"),
      LOG_FORMAT: "json",
      FFMPEG_PATH: tool("ffmpeg"),
      FFPROBE_PATH: tool("ffprobe"),
      YTDLP_PATH: tool("yt-dlp"),
      // one person on their own machine: the first account is the admin, nobody else can reach the port
      SIGNUP_MODE: "open",
      // start without working models: the person chooses them in Settings → System → Models
      MODEL_CHECK: "warn",
      // local transcription is installed only when chosen there (speaches.ts)
      REELSAW_HOST_OFFERS: "speaches",
      ...opts.modelEnv,
      ...overrides(),
    },
  });
  const lines = (chunk: Buffer) => {
    for (const l of chunk.toString("utf8").split("\n")) if (l.trim()) opts.log(l);
  };
  child.stdout?.on("data", lines);
  child.stderr?.on("data", lines);
  child.on("message", (raw) => {
    const m = raw as { type?: string; server?: string } | null;
    if (m?.type === "reelsaw:host-setup" && m.server) opts.onSetupRequest(m.server);
  });

  const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
  await Promise.race([
    waitForHealth(url),
    exited.then((code) => {
      throw new Error(`the Reelsaw server stopped while starting (exit ${code})`);
    }),
  ]);

  return {
    url,
    child,
    stop: async () => {
      if (child.exitCode !== null) return;
      child.send("reelsaw:shutdown");
      await exited;
    },
    send: (msg) => {
      if (child.connected) child.send(msg as never);
    },
  };
}

/** Any server variable (docs/CONFIG.md) set in userData/reelsaw.env wins over what the app sets: the advanced escape hatch */
export const overridesFile = () => path.join(paths.userData(), "reelsaw.env");
function overrides(): Record<string, string> {
  if (!existsSync(overridesFile())) return {};
  return Object.fromEntries(Object.entries(parseEnv(readFileSync(overridesFile(), "utf8"))).filter((e): e is [string, string] => e[1] !== undefined));
}

async function waitForHealth(url: string, timeoutMs = 180_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const ok = await fetch(`${url}/api/health`).then(
      (r) => r.ok,
      () => false,
    );
    if (ok) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`the Reelsaw server did not answer on ${url} within ${timeoutMs / 1000} s`);
}
