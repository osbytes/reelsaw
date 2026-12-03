/**
 * Model servers the process that started Reelsaw can install and run on request. The desktop app offers Speaches
 * (local speech-to-text): nothing is downloaded until an admin asks for it in Settings → Models, then the app installs
 * and starts it, and this module points the OpenAI provider at it, downloads the speech model and selects it.
 *
 * Protocol, over the IPC channel of a forked server (the desktop's apps/desktop/src/server.ts):
 *   env    REELSAW_HOST_OFFERS=speaches          what the host can set up
 *          REELSAW_HOST_SPEACHES_URL=<base>/v1   already installed and running when the server started
 *   server → host  { type: "reelsaw:host-setup", server: "speaches" }
 *   host → server  { type: "reelsaw:host-status", server, status, step?, error?, baseUrl? }
 * Without an IPC channel (Docker, a plain `node`) nothing is offered.
 */
import type { Logger } from "../log.js";
import type { ModelCatalog } from "./catalog.js";
import type { ModelHealth } from "./model-health.js";
import type { ModelSettings } from "./models.js";
import type { ProviderSettings } from "./providers.js";

export const LOCAL_SERVERS = ["speaches"] as const;
export type LocalServer = (typeof LOCAL_SERVERS)[number];
type LocalServerStatus = "absent" | "installing" | "starting" | "ready" | "failed";

export interface LocalServerState {
  server: LocalServer;
  status: LocalServerStatus;
  /** what it is doing now, for the UI */
  step: string | null;
  error: string | null;
  baseUrl: string | null;
}

export interface LocalHost {
  /** the servers the host offers, with their state; empty when nothing is offered */
  offered(): LocalServerState[];
  /** ask the host to install and start one; Reelsaw then switches transcription to it */
  setup(server: LocalServer, actor: Actor): LocalServerState;
}

type Actor = { id: string; email: string };
type StatusMessage = { type: "reelsaw:host-status"; server: LocalServer; status: LocalServerStatus; step?: string; error?: string; baseUrl?: string };

/** the speech model selected after a local setup: about real time on a CPU (what the installers pick without a GPU) */
const LOCAL_WHISPER = "Systran/faster-whisper-small";
const PULL_POLL_MS = 2000;

const isLoopback = (url: string | undefined) => {
  try {
    return !!url && ["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname);
  } catch {
    return false;
  }
};

export function createLocalHost(deps: {
  env: NodeJS.ProcessEnv;
  /** process.send, when this process has an IPC channel */
  send: ((msg: unknown) => boolean) | undefined;
  onMessage: (listener: (msg: unknown) => void) => void;
  providers: ProviderSettings;
  catalog: ModelCatalog;
  models: ModelSettings;
  health: ModelHealth;
  log: Logger;
}): LocalHost {
  const { send, log } = deps;
  const offers = new Set(
    send
      ? (deps.env["REELSAW_HOST_OFFERS"] ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter((s): s is LocalServer => (LOCAL_SERVERS as readonly string[]).includes(s))
      : [],
  );
  const running = deps.env["REELSAW_HOST_SPEACHES_URL"];
  const states = new Map<LocalServer, LocalServerState>(
    [...offers].map((server) => [
      server,
      { server, status: running ? "ready" : "absent", step: null, error: null, baseUrl: running ?? null } satisfies LocalServerState,
    ]),
  );
  /** set while an admin's setup runs in this process: who asked, so the model change is theirs */
  let requestedBy: Actor | null = null;
  // from an admin's "Set up" until the speech model is selected, the model check waits: it would otherwise check
  // the models still in force against the new Speaches, which downloads them (Speaches serves "whisper-1" as large-v3)
  let release: () => void = () => {};
  const hold = () => {
    release();
    release = deps.health.hold();
  };

  // the host may have picked another port than last time: the provider follows wherever it was ours
  if (running) void adopt(running, null);

  deps.onMessage((raw) => {
    const m = raw as Partial<StatusMessage> | null;
    if (m?.type !== "reelsaw:host-status" || !m.server || !states.has(m.server) || !m.status) return;
    states.set(m.server, { server: m.server, status: m.status, step: m.step ?? null, error: m.error ?? null, baseUrl: m.baseUrl ?? null });
    if (m.status === "failed") {
      log.warn({ server: m.server, reason: m.error }, "local model server setup failed");
      requestedBy = null;
    }
    if (m.status === "ready" && m.baseUrl) void adopt(m.baseUrl, requestedBy);
    if (m.status === "failed") release();
  });

  const update = (patch: Partial<LocalServerState>) => {
    const cur = states.get("speaches");
    if (cur) states.set("speaches", { ...cur, ...patch });
  };

  /**
   * Point the OpenAI provider at the local Speaches. Only when that slot is free or already ours: an admin's own
   * OpenAI-compatible server is never taken over. After a setup an admin asked for, download the speech model and
   * select it for transcription and alignment.
   */
  async function adopt(baseUrl: string, actor: Actor | null) {
    const by = actor ?? { id: "system", email: "desktop app" };
    const before = deps.providers.get("openai");
    let switched = false;
    try {
      if (before.baseUrl !== baseUrl && (!before.baseUrl || isLoopback(before.baseUrl) || actor)) {
        // Speaches takes any key; the OpenAI SDK wants one
        await deps.providers.set("openai", { baseUrl, ...(before.apiKey ? {} : { apiKey: "local" }) }, by);
        switched = true;
        log.info({ baseUrl }, "OpenAI provider points at the local Speaches");
      }
      if (!actor) return void deps.health.recheck();
      update({ status: "starting", step: "downloading the speech model" });
      const job = await deps.catalog.pull("openai", LOCAL_WHISPER);
      for (;;) {
        const now = deps.catalog.pulls().find((j) => j.id === job.id);
        if (!now || now.status === "done") break;
        if (now.status !== "running") throw new Error(`the speech model download ${now.status}: ${now.message}`);
        await new Promise((r) => setTimeout(r, PULL_POLL_MS));
      }
      const id = `openai:${LOCAL_WHISPER}`;
      await deps.models.set({ transcription: id, align: id }, actor);
      update({ status: "ready", step: null, error: null, baseUrl });
      release();
      await deps.health.recheck();
      log.info({ model: id }, "transcription runs on the local Speaches");
    } catch (err) {
      // never leave the provider on Speaches with the models in force unchanged: the model check would pull those
      // there (Speaches serves "whisper-1" as large-v3, about 3 GB)
      if (switched && actor)
        await deps.providers
          .set("openai", { baseUrl: before.baseUrl ?? null, ...(before.apiKey ? {} : { apiKey: null }) }, by)
          .catch((e: Error) => log.warn({ err: e }, "could not restore the OpenAI provider"));
      update({ status: "failed", step: null, error: (err as Error).message });
      if (actor) release();
      log.warn({ err }, "could not switch transcription to the local Speaches");
    } finally {
      if (actor) requestedBy = null;
    }
  }

  return {
    offered: () => [...states.values()],
    setup(server, actor) {
      const cur = states.get(server);
      if (!cur || !send) throw new Error(`${server} cannot be set up from here: only the desktop app installs it`);
      // the OpenAI provider is the one slot a Speaches server takes; refuse when the cloud OpenAI runs the language model
      const language = deps.models.get().language;
      const creds = deps.providers.get("openai");
      if (language.startsWith("openai:") && !isLoopback(creds.baseUrl))
        throw new Error(
          "OpenAI runs your language model, and local transcription would take over the OpenAI provider: choose another language model first (Ollama runs locally too)",
        );
      if (cur.status === "installing" || cur.status === "starting") return cur;
      requestedBy = actor;
      hold();
      if (cur.status === "ready" && cur.baseUrl) {
        void adopt(cur.baseUrl, actor);
        return cur;
      }
      const next: LocalServerState = { ...cur, status: "installing", step: "starting the install", error: null };
      states.set(server, next);
      send({ type: "reelsaw:host-setup", server });
      return next;
    },
  };
}
