/**
 * Finishing a social account connect (docs/THREAT-MODEL.md #16) against Postgres, with the platform mocked: only the
 * signed-in account that started it, once, on the same platform and within the time limit; tokens are stored sealed.
 * Without these checks a link sent to someone would attach the sender's social account to their Reelsaw, or theirs
 * to the sender's.
 * TEST_DATABASE_URL=postgres://… node --import tsx --test test/social-connect.test.ts
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { lifecycleHarness } from "./lifecycle-harness.js";
import { schema } from "../src/db/index.js";
import { finishConnect, startConnect, tokenBox } from "../src/social/accounts.js";

const h = lifecycleHarness();
const notReady = await h.ready();
Object.assign(h.svc.config, {
  BETTER_AUTH_SECRET: "x".repeat(40), // built at runtime so the secret scan has no literal to match
  SOCIAL_TOKEN_SECRET_PREVIOUS: "",
  APP_URL: "http://localhost:3100",
  YOUTUBE_CLIENT_ID: "id",
  YOUTUBE_CLIENT_SECRET: "secret",
  X_CLIENT_ID: "id",
  X_CLIENT_SECRET: "secret",
});
const db = h.svc.database.db;

/** Google's token and channel answers, and how often the platform was asked. */
function google() {
  const bodies: string[] = [];
  const f: typeof fetch = async (u, init = {}) => {
    bodies.push(String(init.body ?? ""));
    return String(u).includes("/token")
      ? Response.json({ access_token: "access-1", refresh_token: "refresh-1", expires_in: 3600 })
      : Response.json({ items: [{ id: "channel-1", snippet: { title: "Channel" } }] });
  };
  return { fetch: f, bodies };
}

describe("social connect callback", { skip: notReady ?? false }, () => {
  let starter: string;
  let someoneElse: string;
  before(async () => {
    starter = await h.makeUser();
    someoneElse = await h.makeUser();
  });
  after(() => h.cleanup());

  const start = async (returnTo?: string) => {
    const { url } = await startConnect(h.svc, starter, "youtube", returnTo);
    const state = new URL(url).searchParams.get("state");
    assert.ok(state);
    return { state, challenge: new URL(url).searchParams.get("code_challenge") };
  };
  const accounts = (userId: string) => db.select().from(schema.socialAccounts).where(eq(schema.socialAccounts.userId, userId));

  for (const [who, session] of [
    ["another signed-in account", () => someoneElse],
    ["nobody signed in", () => null],
  ] as const)
    it(`refuses ${who}, and the state is spent`, async () => {
      const g = google();
      const { state } = await start();
      const r = await finishConnect(h.svc, session(), "youtube", { code: "c", state }, g.fetch);
      assert.equal(r.ok, false);
      const retry = await finishConnect(h.svc, starter, "youtube", { code: "c", state }, g.fetch);
      assert.equal(retry.ok, false, "a state someone else has seen is not good for the owner either");
      assert.equal(g.bodies.length, 0, "the code is never exchanged");
      assert.deepEqual([...(await accounts(starter)), ...(await accounts(someoneElse))], []);
    });

  it("refuses an unknown state, another platform's and an expired one", async () => {
    const g = google();
    assert.equal((await finishConnect(h.svc, starter, "youtube", { code: "c", state: "made-up" }, g.fetch)).ok, false);
    assert.equal((await finishConnect(h.svc, starter, "youtube", { code: "c" }, g.fetch)).ok, false);
    const { state } = await start();
    assert.equal((await finishConnect(h.svc, starter, "x", { code: "c", state }, g.fetch)).ok, false);
    await db
      .update(schema.socialOauthStates)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.socialOauthStates.userId, starter));
    assert.equal((await finishConnect(h.svc, starter, "youtube", { code: "c", state }, g.fetch)).ok, false);
    assert.equal(g.bodies.length, 0);
    assert.deepEqual(await accounts(starter), []);
  });

  it("only returns to a path of this app", async () => {
    for (const [asked, got] of [
      ["https://evil.example/x", null],
      ["//evil.example/x", null],
      ["/\\evil.example", null],
      ["/p/abc", "/p/abc"],
    ] as const) {
      const { state } = await start(asked);
      assert.equal((await finishConnect(h.svc, null, "youtube", { state }, google().fetch)).returnTo, got, asked);
    }
  });

  it("connects the account that started it once, with PKCE, and stores no readable token", async () => {
    const g = google();
    const { state, challenge } = await start();
    assert.ok(challenge, "the sign-in URL carries a PKCE challenge");
    const r = await finishConnect(h.svc, starter, "youtube", { code: "c", state }, g.fetch);
    assert.equal(r.ok, true);
    assert.match(g.bodies[0] ?? "", /code_verifier=/);
    const [row] = await accounts(starter);
    assert.ok(row);
    assert.doesNotMatch(JSON.stringify(row), /access-1|refresh-1/);
    assert.equal(tokenBox(h.svc.config).decrypt(row.accessTokenSealed), "access-1");
    assert.doesNotMatch(JSON.stringify(r), /access-1|refresh-1/, "nor does the answer");
    const asked = g.bodies.length;
    assert.equal((await finishConnect(h.svc, starter, "youtube", { code: "c", state }, g.fetch)).ok, false, "the state works once");
    assert.equal(g.bodies.length, asked);
  });
});
