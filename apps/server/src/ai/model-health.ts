/**
 * Whether the models in force answer. Boot checks them (services.ts); with MODEL_CHECK=strict (the default) a failure
 * stops boot, with `warn` (the desktop app) the server starts anyway so an admin can choose models in Settings →
 * Models, and this holds the reason until they work. While a problem stands it is checked again every half minute and
 * after every change in Settings → Models, so a model server that comes up later (Ollama, Speaches) clears it.
 */
import type { Logger } from "../log.js";

export interface ModelHealth {
  /** why the models in force do not work; null when they do */
  problem(): string | null;
  /** boot found a problem: hold it and keep checking */
  fail(reason: string): void;
  /** check now (a change in Settings → Models); resolves to the problem left, if any */
  recheck(): Promise<string | null>;
  /** skip checks until the returned release is called: a local model server being set up does not serve the models in force yet */
  hold(): () => void;
  stop(): void;
}

const RECHECK_MS = 30_000;

export function createModelHealth(check: () => Promise<void>, log: Logger): ModelHealth {
  let problem: string | null = null;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<string | null> | null = null;
  let holds = 0;

  const schedule = () => {
    if (timer || !problem) return;
    timer = setInterval(() => void recheck(), RECHECK_MS);
    timer.unref();
  };
  const unschedule = () => {
    clearInterval(timer);
    timer = undefined;
  };

  function recheck(): Promise<string | null> {
    if (!problem) return Promise.resolve(null); // only a standing problem is checked again: working models stay trusted
    if (holds > 0) return Promise.resolve(problem);
    running ??= check()
      .then(() => {
        log.info({ module: "models" }, "the models in force answer now");
        problem = null;
        unschedule();
        return null;
      })
      .catch((err: Error) => {
        problem = err.message;
        return problem;
      })
      .finally(() => {
        running = null;
      });
    return running;
  }

  return {
    problem: () => problem,
    fail(reason) {
      problem = reason;
      schedule();
    },
    recheck,
    hold() {
      holds++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        holds--;
      };
    },
    stop: unschedule,
  };
}
