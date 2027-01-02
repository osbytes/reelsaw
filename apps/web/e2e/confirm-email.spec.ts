/**
 * Sign-up on an instance that confirms emails: the card after it says where the link went, and offers no sign-in form
 * that can only be refused. The stack under test does not send mail, so Better Auth's answers and the "this server has
 * email" field are mocked.
 */
import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

test.use({ storageState: { cookies: [], origins: [] } });

const EMAIL = "ada@example.test";

/** The server's own status, saying it can send mail. */
async function emailOn(page: Page) {
  await page.route("**/api/trpc/**", async (route) => {
    const names = (new URL(route.request().url()).pathname.split("/trpc/")[1] ?? "").split(",");
    const at = names.indexOf("system.status");
    if (at < 0) return route.continue();
    const response = await route.fetch();
    const body = await response.json();
    const data = (Array.isArray(body) ? body[at] : body).result.data;
    (data.json ?? data).emailEnabled = true;
    await route.fulfill({ response, json: body });
  });
}

async function signUp(page: Page) {
  await emailOn(page);
  await page.route("**/api/auth/sign-up/email", (route) => route.fulfill({ json: { token: null, user: { id: "u1", email: EMAIL, name: "Ada" } } }));
  await page.goto("/signup");
  await page.getByLabel("Email").fill(EMAIL);
  await page.getByLabel("Password").fill("a-long-password");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("heading", { name: "Check your email" })).toBeVisible();
}

test("after sign-up the card names the address and survives a reload", async ({ page }) => {
  await signUp(page);
  await expect(page.getByText(EMAIL)).toBeVisible();
  await expect(page.getByLabel("Password")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Sign in", exact: true })).toHaveCount(0);
  expect((await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze()).violations).toEqual([]);
  await page.reload();
  await expect(page.getByText(EMAIL)).toBeVisible();
});

test("sends the link again to that address", async ({ page }) => {
  await signUp(page);
  let sentTo: unknown;
  await page.route("**/api/auth/send-verification-email", (route) => {
    sentTo = route.request().postDataJSON().email;
    return route.fulfill({ json: { status: true } });
  });
  await page.getByRole("button", { name: "Send the link again" }).click();
  await expect(page.getByRole("status")).toContainText("we sent a new link");
  expect(sentTo).toBe(EMAIL);
});

test("signing in before the link is opened comes back to the card and says why", async ({ page }) => {
  await signUp(page);
  await page.route("**/api/auth/sign-in/email", (route) => route.fulfill({ status: 403, json: { code: "EMAIL_NOT_VERIFIED", message: "Email not verified" } }));
  await page.getByRole("button", { name: "Already confirmed? Sign in" }).click();
  await expect(page.getByLabel("Password")).toHaveValue("a-long-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Check your email" })).toBeVisible();
  await expect(page.getByRole("alert")).toContainText("not confirmed yet");
});

test("a mistyped address goes back to the sign-up form", async ({ page }) => {
  await signUp(page);
  await page.getByRole("button", { name: /Sign up with another/ }).click();
  await expect(page.getByLabel("Email")).toHaveValue(EMAIL);
  await expect(page.getByRole("button", { name: "Create account" })).toBeVisible();
});
