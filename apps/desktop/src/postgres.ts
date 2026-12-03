// A private Postgres cluster in userData/postgres, from the binaries in the @embedded-postgres/<platform> package.
// pg_ctl (not a child process this app holds) starts and stops it: a fast, clean shutdown on every platform (Windows
// has no SIGINT to send postgres), and a cluster left running by a crash is found and restarted on the next launch.
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { paths } from "./paths.js";

const run = promisify(execFile);

/**
 * `pg_ctl start` leaves postgres running with pg_ctl's stdout and stderr: waiting on those pipes (execFile) never ends
 * on Windows. Its output goes to the -l log file anyway, so only the exit code is awaited.
 */
function runNoOutput(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: "ignore", windowsHide: true });
    child.once("error", reject);
    child.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${path.basename(cmd)} exited with ${code}`))));
  });
}

type Binaries = { pg_ctl: string; initdb: string };

async function binaries(): Promise<Binaries> {
  const os = process.platform === "win32" ? "windows" : process.platform;
  const pkg = `@embedded-postgres/${os}-${process.arch}`;
  try {
    return (await import(pkg)) as Binaries;
  } catch (err) {
    throw new Error(`no Postgres build for ${process.platform}-${process.arch} (${pkg})`, { cause: err });
  }
}

export type Cluster = { url: string; stop: () => Promise<void> };

export async function startPostgres(opts: { port: number; password: string; log: (line: string) => void }): Promise<Cluster> {
  const { pg_ctl, initdb } = await binaries();
  const root = path.join(paths.userData(), "postgres");
  const dataDir = path.join(root, "data");
  const logFile = path.join(root, "postgres.log");
  mkdirSync(root, { recursive: true });

  if (!existsSync(path.join(dataDir, "PG_VERSION"))) {
    opts.log("creating the database");
    rmSync(dataDir, { recursive: true, force: true }); // a half-made cluster from an interrupted first run
    const pwfile = path.join(root, ".pwfile");
    writeFileSync(pwfile, opts.password, { mode: 0o600 });
    try {
      await run(initdb, ["-D", dataDir, "-U", "reelsaw", `--pwfile=${pwfile}`, "-A", "scram-sha-256", "-E", "UTF8", "--no-locale"]);
    } finally {
      rmSync(pwfile, { force: true });
    }
  }

  // a cluster still up from a run that crashed may hold another port: stop it, then start on ours
  if (
    await run(pg_ctl, ["status", "-D", dataDir]).then(
      () => true,
      () => false,
    )
  ) {
    opts.log("stopping a database left running");
    await run(pg_ctl, ["stop", "-D", dataDir, "-m", "fast", "-w"]).catch(() => undefined);
  }

  opts.log("starting the database");
  await runNoOutput(pg_ctl, ["start", "-D", dataDir, "-l", logFile, "-w", "-t", "60", "-o", `-p ${opts.port} -h 127.0.0.1`]).catch((err: unknown) => {
    throw new Error(`Postgres did not start (its log: ${logFile})`, { cause: err });
  });

  return {
    // the cluster is Reelsaw's alone, so the default database serves
    url: `postgres://reelsaw:${encodeURIComponent(opts.password)}@127.0.0.1:${opts.port}/postgres`,
    stop: async () => {
      await run(pg_ctl, ["stop", "-D", dataDir, "-m", "fast", "-w", "-t", "60"]).catch((err: unknown) => opts.log(`database stop failed: ${String(err)}`));
    },
  };
}
