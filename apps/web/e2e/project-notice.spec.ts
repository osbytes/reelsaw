/**
 * A failed project's notice on a phone sits under the Transcript / Clips / Activity tabs, in its own place: laid over
 * them, it hid the only way to the activity log, and it cannot be dismissed.
 */
import { expect, test } from "@playwright/test";
import { seedProject } from "./seed";

let projectId: string | null = null;
test.beforeAll(() => {
  projectId = seedProject("failed");
});

test("a failed project's tabs stay in reach on a phone", async ({ page }, info) => {
  test.skip(info.project.name !== "phone", "the tabs are the phone layout");
  test.skip(!projectId, "no instance to seed a project");
  await page.goto(`/p/${projectId}`);
  const notice = page.getByRole("alert").filter({ hasText: "failed" });
  await expect(notice).toBeVisible();
  // a click lands on the tab itself, or Playwright reports what covers it
  const activity = page.getByRole("button", { name: "Activity", exact: true });
  await activity.click({ timeout: 5_000 });
  const [tab, box] = [await activity.boundingBox(), await notice.boundingBox()];
  expect(box?.y ?? 0).toBeGreaterThanOrEqual((tab?.y ?? 0) + (tab?.height ?? 0));
  const clips = page.getByRole("button", { name: /^Clips/ });
  await clips.click({ timeout: 5_000 });
  await expect(notice).toBeVisible();
});
