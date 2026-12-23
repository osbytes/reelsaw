/**
 * Checking a link asks another site and can take seconds. A tRPC batch is answered when its slowest call is, so the
 * check has to travel in a request of its own (src/lib/trpc.ts) or the rest of New project waits for it.
 */
import { expect, test } from "@playwright/test";

test("a link's check does not share a request with the rest of the page", async ({ page }) => {
  const check = page.waitForRequest((r) => new URL(r.url()).pathname.includes("projects.checkSource"));
  await page.goto(`/new?url=${encodeURIComponent("https://example.com/video.mp4")}`);
  expect(new URL((await check).url()).pathname).toBe("/api/trpc/projects.checkSource");
});
