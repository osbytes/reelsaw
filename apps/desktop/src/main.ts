// Reelsaw desktop: a private Postgres, the Reelsaw server on Electron's Node, and a window on it. No Docker.
import { app, BrowserWindow, dialog, shell } from "electron";
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { missingBuildOutputs, paths } from "./paths.js";
import { pickPort } from "./ports.js";
import { type Cluster, startPostgres } from "./postgres.js";
import { overridesFile, type Server, startServer } from "./server.js";
import { settings } from "./settings.js";
import { installSpeaches, type Speaches, speachesInstalled, startSpeaches } from "./speaches.js";

// a second, throwaway profile (settings, database, projects) for development and tests
if (process.env["REELSAW_DESKTOP_DATA"]) app.setPath("userData", path.resolve(process.env["REELSAW_DESKTOP_DATA"]));

let splash: BrowserWindow | null = null;
let main: BrowserWindow | null = null;
let cluster: Cluster | null = null;
let server: Server | null = null;
let speaches: Speaches | null = null;
let quitting = false;
const recent: string[] = []; // the last lines, shown when something fails

function log(line: string) {
  recent.push(line);
  if (recent.length > 40) recent.shift();
  try {
    mkdirSync(paths.userData(), { recursive: true });
    appendFileSync(path.join(paths.userData(), "desktop.log"), `${new Date().toISOString()} ${line}\n`);
  } catch {
    // a log write must never stop the app
  }
}

function status(text: string) {
  log(text);
  if (splash && !splash.isDestroyed()) splash.webContents.send("status", text);
}

function window(file: string, size: { width: number; height: number }) {
  const w = new BrowserWindow({
    ...size,
    resizable: false,
    title: "Reelsaw",
    webPreferences: { preload: paths.preload, contextIsolation: true, sandbox: true },
  });
  w.setMenuBarVisibility(false);
  void w.loadFile(path.join(paths.static, file));
  return w;
}

const OLLAMA = "http://127.0.0.1:11434";

/** Ollama's installed models, when it runs on this machine */
async function ollamaModels(): Promise<string[]> {
  const res = await fetch(`${OLLAMA}/api/tags`, { signal: AbortSignal.timeout(2000) }).catch(() => null);
  if (!res?.ok) return [];
  const body = (await res.json()) as { models?: { name: string }[] };
  return (body.models ?? []).map((m) => m.name);
}

/**
 * The models Reelsaw starts with. Ollama, when it runs here, is listed in Settings → Models and runs the language model
 * if it has one; everything else (cloud keys, local transcription) is chosen there and kept in Reelsaw's database.
 */
async function modelEnv(): Promise<Record<string, string>> {
  const installed = await ollamaModels();
  return {
    OPENAI_COMPATIBLE_BASE_URL: `${OLLAMA}/v1`,
    OPENAI_COMPATIBLE_API_KEY: "ollama",
    ...(installed[0] ? { AI_MODEL: `compat:${installed[0]}` } : {}),
  };
}

type HostStatus = { status: "installing" | "starting" | "ready" | "failed"; step?: string; error?: string; baseUrl?: string };
const hostStatus = (s: HostStatus) => server?.send({ type: "reelsaw:host-status", server: "speaches", ...s });

/** Speaches stopped on its own: Settings → Models says so and offers to start it again */
function speachesExited(code: number | null) {
  log(`speaches stopped unexpectedly (exit ${code})`);
  speaches = null;
  hostStatus({ status: "failed", error: `Speaches stopped unexpectedly (exit ${code}); its output is in desktop.log` });
}

/** Settings → Models asked for local transcription: install Speaches if needed, start it, tell the server where */
let settingUp = false;
async function setupSpeaches() {
  if (settingUp) return;
  settingUp = true;
  try {
    if (!speaches) {
      if (!speachesInstalled()) await installSpeaches((step) => (log(`speaches: ${step}`), hostStatus({ status: "installing", step })));
      hostStatus({ status: "starting", step: "starting Speaches" });
      speaches = await startSpeaches(await speachesPort(), log, speachesExited);
    }
    hostStatus({ status: "ready", baseUrl: speaches.url });
  } catch (err) {
    log(`speaches setup failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    hostStatus({ status: "failed", error: err instanceof Error ? err.message : String(err) });
  } finally {
    settingUp = false;
  }
}

async function speachesPort() {
  const port = await pickPort(settings.get().speachesPort);
  settings.update({ speachesPort: port });
  return port;
}

async function boot() {
  const missing = missingBuildOutputs();
  if (missing.length) throw new Error(`Build outputs are missing:\n${missing.join("\n")}`);

  splash = window("splash.html", { width: 420, height: 260 });

  const stored = settings.get();
  const pgPort = await pickPort(stored.pgPort);
  cluster = await startPostgres({ port: pgPort, password: stored.pgPassword, log: status });

  // local transcription set up on an earlier run starts with the app; a first setup waits for Settings → Models
  if (speachesInstalled()) {
    status("starting local transcription");
    speaches = await startSpeaches(await speachesPort(), log, speachesExited).catch((err: unknown) => {
      log(`speaches did not start: ${String(err)}`); // Reelsaw starts anyway and says so under Settings → Models
      return null;
    });
  }

  status("starting Reelsaw");
  const appPort = await pickPort(stored.appPort);
  settings.update({ pgPort, appPort });
  server = await startServer({
    port: appPort,
    databaseUrl: cluster.url,
    authSecret: stored.authSecret,
    modelEnv: { ...(await modelEnv()), ...(speaches ? { REELSAW_HOST_SPEACHES_URL: speaches.url } : {}) },
    log,
    onSetupRequest: (what) => {
      if (what === "speaches") void setupSpeaches();
    },
  });
  const appUrl = server.url;
  server.child.on("exit", (code) => {
    if (quitting) return;
    dialog.showErrorBox("Reelsaw stopped", `The Reelsaw server exited (code ${code}).\n\n${recent.slice(-15).join("\n")}`);
    app.quit();
  });

  main = new BrowserWindow({ width: 1400, height: 900, title: "Reelsaw", show: false, webPreferences: { contextIsolation: true, sandbox: true } });
  main.setMenuBarVisibility(false);
  main.on("closed", () => {
    main = null;
  });
  // links to other sites open in the person's browser, not inside the app
  const own = (url: string) => url.startsWith(`${appUrl}/`) || url === appUrl;
  main.webContents.setWindowOpenHandler(({ url }) => {
    if (!own(url)) void shell.openExternal(url);
    return { action: own(url) ? "allow" : "deny" };
  });
  main.webContents.on("will-navigate", (e, url) => {
    if (!own(url)) {
      e.preventDefault();
      void shell.openExternal(url);
    }
  });
  main.once("ready-to-show", () => {
    main?.show();
    splash?.destroy();
    splash = null;
  });
  await main.loadURL(server.url);
}

async function shutdown() {
  quitting = true;
  try {
    main?.hide();
    if (server && server.child.exitCode === null) {
      // the server waits for running renders (SHUTDOWN_GRACE_SECONDS) before it exits
      if (!splash || splash.isDestroyed()) splash = window("splash.html", { width: 420, height: 260 });
      status("finishing running jobs, then closing");
      await server.stop();
    }
  } catch (err) {
    log(`server stop failed: ${String(err)}`);
  } finally {
    speaches?.stop();
    // whatever happened above, the database is never left running
    await cluster?.stop();
    log("stopped");
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    const w = main ?? splash;
    if (w) {
      if (w.isMinimized()) w.restore();
      w.focus();
    }
  });

  app.on("before-quit", (e) => {
    if (quitting) return;
    e.preventDefault();
    void shutdown().finally(() => app.exit(0));
  });
  app.on("window-all-closed", () => app.quit());

  app
    .whenReady()
    .then(boot, () => undefined)
    .catch((err: unknown) => {
      log(`boot failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      dialog.showErrorBox(
        "Reelsaw could not start",
        `${err instanceof Error ? err.message : String(err)}\n\n${recent.slice(-15).join("\n")}\n\nLog: ${path.join(paths.userData(), "desktop.log")}\nSettings override: ${overridesFile()}`,
      );
      app.quit();
    });
}
