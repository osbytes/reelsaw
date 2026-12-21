/**
 * When a share link stops working (docs/THREAT-MODEL.md #10): the token resolves while the link is active, and gives
 * the same 404 once it expired, was revoked (one link, per clip, per project, or all), its project went to the trash,
 * its owner was banned, or the extension is wrong. A stopped link is never handed out again, and Clear deletes only
 * stopped links. Needs Postgres only (lifecycle-harness.ts).
 * node --import tsx --test test/media-links-expiry.test.ts
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { clearStoppedLinks, getOrCreateLink, listLinks, resolveToken, revokeLinks, type MediaLinkView } from "../src/media-links/service.js";
import { lifecycleHarness } from "./lifecycle-harness.js";

const h = lifecycleHarness();
const notReady = await h.ready();

Object.assign(h.svc.config, { BETTER_AUTH_SECRET: randomBytes(32).toString("hex"), APP_URL: "http://localhost:3000" });
Object.assign(h.svc.settings.get(), { MEDIA_LINK_TTL_DAYS: 90, MEDIA_LINK_ALLOW_NEVER: true });

after(() => h.cleanup());

/** The token and extension in a link's URL (`/m/<token>/<name>.<ext>`), as the share-link route reads them. */
function parts(link: MediaLinkView) {
  const [, , token = "", file = ""] = new URL(link.url).pathname.split("/");
  return { token, ext: file.split(".").pop() ?? "" };
}
async function resolves(link: MediaLinkView, now?: number) {
  const { token, ext } = parts(link);
  return resolveToken(h.svc, token, ext, now);
}
function assertMiss(hit: Awaited<ReturnType<typeof resolveToken>>) {
  assert.equal(hit.ok, false);
  if (!hit.ok) assert.equal(hit.status, 404);
}

describe("share links stop working", { skip: notReady ?? false }, () => {
  let owner: string;
  let projectId: string;
  let clipId: string;
  let link: (label: string, ttlDays?: number | null) => Promise<MediaLinkView>;
  before(async () => {
    owner = await h.makeUser();
    projectId = await h.makeProject(owner, "done");
    clipId = await h.makeClip(projectId, 0, "done", { outputKey: "clips/x.mp4" });
    // a label always makes a separate link, so each case gets its own
    link = (label, ttlDays) => getOrCreateLink(h.svc, owner, { kind: "clip", clipId }, { source: "ui", label, ...(ttlDays !== undefined ? { ttlDays } : {}) });
  });

  it("an active link resolves to its clip", async () => {
    const l = await link("active");
    assert.equal(l.state, "active");
    const hit = await resolves(l);
    assert.equal(hit.ok, true);
    if (hit.ok) assert.equal(hit.clip?.id, clipId);
  });

  it("the wrong extension is a miss", async () => {
    const l = await link("ext");
    assertMiss(await resolveToken(h.svc, parts(l).token, "zip"));
  });

  it("a link answers 404 from the moment it expires", async () => {
    const l = await link("ttl", 1);
    assert.ok(l.expiresAt);
    const at = l.expiresAt.getTime();
    assert.equal((await resolves(l, at - 1000)).ok, true);
    assertMiss(await resolves(l, at));
  });

  it("an expired row stops resolving and leaves the active list", async () => {
    const l = await link("past");
    await h.pool.query(`update media_links set expires_at = now() - interval '1 minute' where id = $1`, [l.id]);
    assertMiss(await resolves(l));
    const all = await listLinks(h.svc, owner, { clipId });
    assert.equal(all.items.find((x) => x.id === l.id)?.state, "expired");
    const active = await listLinks(h.svc, owner, { clipId, active: true });
    assert.ok(!active.items.some((x) => x.id === l.id));
  });

  it("a never-expiring link has no expiry and resolves", async () => {
    const l = await link("never", null);
    assert.equal(l.expiresAt, null);
    assert.equal((await resolves(l)).ok, true);
  });

  it("revoking one link stops only that link", async () => {
    const a = await link("revoke-a");
    const b = await link("revoke-b");
    assert.equal(await revokeLinks(h.svc, owner, { linkId: a.id }), 1);
    assertMiss(await resolves(a));
    assert.equal((await resolves(b)).ok, true);
    // revoking again changes nothing
    assert.equal(await revokeLinks(h.svc, owner, { linkId: a.id }), 0);
  });

  it("another account cannot revoke the owner's link", async () => {
    const other = await h.makeUser();
    const l = await link("foreign");
    await assert.rejects(revokeLinks(h.svc, other, { linkId: l.id }), /No such share link/);
    assert.equal(await revokeLinks(h.svc, other, { all: true }), 0);
    assert.equal((await resolves(l)).ok, true);
  });

  it("a revoked or expired link is never handed out again", async () => {
    const first = await getOrCreateLink(h.svc, owner, { kind: "clip", clipId }, { source: "mcp" });
    await revokeLinks(h.svc, owner, { linkId: first.id });
    const second = await getOrCreateLink(h.svc, owner, { kind: "clip", clipId }, { source: "mcp" });
    assert.notEqual(second.id, first.id);
    assert.equal((await resolves(second)).ok, true);
    await h.pool.query(`update media_links set expires_at = now() - interval '1 minute' where id = $1`, [second.id]);
    const third = await getOrCreateLink(h.svc, owner, { kind: "clip", clipId }, { source: "mcp" });
    assert.notEqual(third.id, second.id);
  });

  it("revoking per clip and per project stops every link of it", async () => {
    const p2 = await h.makeProject(owner, "done");
    const c2 = await h.makeClip(p2, 0, "done", { outputKey: "clips/y.mp4" });
    const c3 = await h.makeClip(p2, 1, "done", { outputKey: "clips/z.mp4" });
    const l2 = await getOrCreateLink(h.svc, owner, { kind: "clip", clipId: c2 }, { source: "ui" });
    const l3 = await getOrCreateLink(h.svc, owner, { kind: "clip", clipId: c3 }, { source: "ui" });
    const zip = await getOrCreateLink(h.svc, owner, { kind: "export", projectId: p2 }, { source: "ui" });
    assert.equal(await revokeLinks(h.svc, owner, { clipId: c2 }), 1);
    assertMiss(await resolves(l2));
    assert.equal((await resolves(l3)).ok, true);
    assert.equal(await revokeLinks(h.svc, owner, { projectId: p2 }), 2);
    assertMiss(await resolves(l3));
    assertMiss(await resolves(zip));
  });

  it("a project in the trash or a banned owner turns its links off", async () => {
    const p = await h.makeProject(owner, "done");
    const c = await h.makeClip(p, 0, "done", { outputKey: "clips/t.mp4" });
    const l = await getOrCreateLink(h.svc, owner, { kind: "clip", clipId: c }, { source: "ui" });
    await h.pool.query(`update projects set deleted_at = now() where id = $1`, [p]);
    assertMiss(await resolves(l));
    await h.pool.query(`update projects set deleted_at = null where id = $1`, [p]);
    assert.equal((await resolves(l)).ok, true);
    await h.pool.query(`update "user" set banned = true where id = $1`, [owner]);
    try {
      assertMiss(await resolves(l));
    } finally {
      await h.pool.query(`update "user" set banned = false where id = $1`, [owner]);
    }
  });

  it("Clear deletes stopped links and keeps the ones that work", async () => {
    const keep = await link("keep");
    const gone = await link("gone");
    await revokeLinks(h.svc, owner, { linkId: gone.id });
    assert.ok((await clearStoppedLinks(h.svc, owner)) >= 1);
    const ids = new Set((await listLinks(h.svc, owner, { limit: 100 })).items.map((x) => x.id));
    assert.ok(ids.has(keep.id));
    assert.ok(!ids.has(gone.id));
    assert.equal(await clearStoppedLinks(h.svc, owner), 0);
  });

  it("revoking all of an account's links stops every one", async () => {
    const l = await link("all");
    assert.ok((await revokeLinks(h.svc, owner, { all: true })) >= 1);
    assertMiss(await resolves(l));
    assert.equal((await listLinks(h.svc, owner, { active: true })).items.length, 0);
  });
});
