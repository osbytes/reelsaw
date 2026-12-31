/**
 * The top bar with an alert chip ("Jobs paused", which every account can see): the chip takes room the links had, and
 * the account menu used to end past the edge of a phone, where nothing scrolls to it. The clip
 * editor's bar has the same chip, and Save at its end.
 */
import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { seedProject } from "./seed";

/** The server's own answer, with one field changed: a stack under test is not short of anything. */
async function pauseJobs(page: Page) {
  await page.route("**/api/trpc/**", async (route) => {
    const names = (new URL(route.request().url()).pathname.split("/trpc/")[1] ?? "").split(",");
    const at = names.indexOf("system.status");
    if (at < 0) return route.continue();
    const response = await route.fetch();
    const body = await response.json();
    const data = (Array.isArray(body) ? body[at] : body).result.data;
    (data.json ?? data).paused = "memory";
    await route.fulfill({ response, json: body });
  });
}

test("an alert chip leaves search and the account menu on screen", async ({ page }) => {
  await pauseJobs(page);
  for (const width of [360, 390, 640, 768, 1280]) {
    await page.setViewportSize({ width, height: 780 });
    await page.goto("/library");
    const bar = page.locator("header");
    await expect(bar.getByText(/paused/i).filter({ visible: true })).toBeVisible();
    const names = await new AxeBuilder({ page }).include("header").withRules(["label-content-name-mismatch"]).analyze();
    expect(names.violations, `${width} px: names say what the bar shows`).toEqual([]);
    for (const control of [bar.getByRole("button", { name: "Search" }), bar.getByRole("button", { name: "Account", exact: true })]) {
      const box = await control.boundingBox();
      expect(box?.width ?? 0, `${width} px: not squashed`).toBeGreaterThanOrEqual(30);
      expect((box?.x ?? 0) + (box?.width ?? 0), `${width} px: ends inside the screen`).toBeLessThanOrEqual(width);
    }
    // a link that no longer fits is still reachable
    await bar.getByRole("link", { name: "Templates" }).click({ timeout: 5_000 });
    await expect(page).toHaveURL(/\/templates$/);
  }
});

test("an alert chip leaves the clip editor's Save on screen", async ({ page }, info) => {
  // it sets its own widths, and seeding renders video, which slows the specs beside it: once is enough
  test.skip(info.project.name !== "desktop", "covers every width itself");
  test.setTimeout(180_000);
  const projectId = seedProject("full-done");
  test.skip(!projectId, "no instance to seed a project");
  const res = await page.request.get(`/api/trpc/projects.get?input=${encodeURIComponent(JSON.stringify({ id: projectId }))}`);
  const clipId = ((await res.json()) as { result: { data: { clips: Array<{ id: string }> } } }).result.data.clips[0]?.id;
  await pauseJobs(page);
  await page.goto(`/p/${projectId}/clips/${clipId}`);
  const bar = page.locator("header");
  await expect(bar.getByRole("button", { name: /save/i }).first()).toBeVisible();
  for (const width of [390, 640, 768, 1024]) {
    await page.setViewportSize({ width, height: 780 });
    await expect(bar.getByText(/paused|alerts/i).filter({ visible: true })).toBeVisible();
    const end = () => bar.evaluate((el) => Math.max(...[...el.querySelectorAll("a, button")].map((x) => x.getBoundingClientRect().right)));
    await expect.poll(end, { message: `${width} px: every control ends inside the screen` }).toBeLessThanOrEqual(width);
  }
});
