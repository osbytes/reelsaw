import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../../..");
/** The operator CLI of the instance under test: the compose stack's, or REELSAW_CLI for one started another way. */
const CLI = (process.env["REELSAW_CLI"] ?? "docker compose exec -T app reelsaw").split(" ");

/**
 * A project in a known state (`reelsaw scenario <name>`) for the e2e account; null when there is no instance to seed
 * (local runs only: CI fails instead).
 */
export function seedProject(scenario: string): string | null {
  const { email } = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, ".auth", "user.json"), "utf8")) as { email: string };
  const [bin = "docker", ...args] = CLI;
  try {
    const out = execFileSync(bin, [...args, "scenario", scenario, "--user", email], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return /→ ([0-9a-f-]{36})/.exec(out)?.[1] ?? null;
  } catch (e) {
    if (process.env["CI"]) throw e;
    return null;
  }
}
