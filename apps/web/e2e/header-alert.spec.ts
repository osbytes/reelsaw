/**
 * The top bar with an alert chip ("Jobs paused", which every account can see): the chip takes room the links had, and
 * the account menu used to end past the edge of a phone, where nothing scrolls to it.
 */
import { expect, test } from "@playwright/test";

test("an alert chip leaves search and the account menu on screen", async ({ page }) => {
  // the server's own answer, with one field changed: a stack under test is not short of anything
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
  for (const width of [360, 390, 640, 768, 1280]) {
    await page.setViewportSize({ width, height: 780 });
    await page.goto("/library");
    const bar = page.locator("header");
    await expect(bar.getByText(/paused/i).filter({ visible: true })).toBeVisible();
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
