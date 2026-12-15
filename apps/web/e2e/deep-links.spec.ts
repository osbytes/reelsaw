/**
 * Deep links survive the page's own hash writes (docs/PRINCIPLES.md, "The URL is state"). A value that is applied
 * late (the editor's #t, once the video's metadata loads) must not be overwritten by the page's starting state
 * before it is read. Seeds a finished project through the operator CLI, so it needs the compose stack (CI's stack
 * job, or `docker compose up` locally with COMPOSE_FILE as the stack job sets it).
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const { email } = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, ".auth", "user.json"), "utf8")) as { email: string };

/** A done project with clips for the e2e account; null when there is no compose stack to seed (local runs only). */
function seed(): string | null {
  try {
    const out = execFileSync("docker", ["compose", "exec", "-T", "app", "reelsaw", "scenario", "full-done", "--user", email], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return /→ ([0-9a-f-]{36})/.exec(out)?.[1] ?? null;
  } catch (e) {
    if (process.env["CI"]) throw e;
    return null;
  }
}

test.describe.configure({ mode: "serial" });
let projectId: string | null = null;
test.beforeAll(() => {
  projectId = seed();
});

test("a clip editor link with #t opens at that time and keeps it", async ({ page }) => {
  test.skip(!projectId, "no compose stack to seed a project");
  // a clip of the seeded project, from the API the project page reads
  const res = await page.request.get(`/api/trpc/projects.get?input=${encodeURIComponent(JSON.stringify({ id: projectId }))}`);
  expect(res.ok()).toBe(true);
  const clipId = ((await res.json()) as { result: { data: { clips: Array<{ id: string }> } } }).result.data.clips[0]?.id;
  expect(clipId).toBeTruthy();
  await page.goto(`/p/${projectId}/clips/${clipId}#t=3`);
  // the source video has its metadata, so the editor has applied (or dropped) the link's time
  await expect.poll(() => page.evaluate(() => [...document.querySelectorAll("video")].some((v) => v.readyState >= 1)), { timeout: 30_000 }).toBe(true);
  // past the playhead writer's debounce: a page that wrote its starting state first would have cleared t by now
  await page.waitForTimeout(1500);
  expect(new URLSearchParams(new URL(page.url()).hash.slice(1)).get("t")).toBe("3");
});
