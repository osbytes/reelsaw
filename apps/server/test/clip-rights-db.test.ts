/**
 * Clip rights against Postgres: the campaign refresh stores, re-reads only what changed, ends what vanished; the
 * provider deps find active campaigns by ref and keep creator answers; the purge takes old rows out.
 * Run: pnpm --filter @reelsaw/server test   (needs `docker compose up`, or TEST_DATABASE_URL)
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { pino } from "pino";
import { createDatabase, type Database } from "../src/db/index.js";
import { refreshSite, purgeRights } from "../src/rights/campaigns/refresh.js";
import type { CampaignListing, CampaignRecord, CampaignSite } from "../src/rights/campaigns/site.js";
import { providerDeps } from "../src/rights/deps.js";
import { projectClipRights, setClipRightsDismissal } from "../src/rights/notice.js";
import type { Services } from "../src/services.js";
import { dotenv } from "./helpers.js";

const log = pino({ level: "silent" });
const url = process.env.TEST_DATABASE_URL ?? `postgres://reelsaw:${dotenv().POSTGRES_PASSWORD ?? "reelsaw"}@127.0.0.1:5432/reelsaw`;
const SITE = `test-${process.pid}`;
const day = 86_400_000;

/** A marketplace in memory: its listings and pages are whatever the test sets. */
function fakeSite(pages: Map<string, CampaignRecord | null>, listings: () => CampaignListing[]) {
  const reads: string[] = [];
  const site: CampaignSite = {
    id: SITE,
    label: "Test Rewards",
    list: async () => listings(),
    read: async (l) => {
      reads.push(l.externalId);
      return pages.get(l.externalId) ?? null;
    },
  };
  return { site, reads };
}

const record = (links: string[], status = "active"): CampaignRecord => ({
  title: "Clip my streams",
  organization: "Agency",
  status,
  platforms: ["tiktok"],
  payouts: [{ platform: "tiktok", centsPer1kViews: 100, currency: "USD" }],
  // the fake resolver below passes each "link" through as the ref it names
  links,
});

describe("clip rights in the database", () => {
  let database: Database;
  before(async () => {
    database = createDatabase(url, log);
    await database.migrate();
  });
  after(async () => {
    await database.pool.query(`delete from rights_campaigns where site = $1`, [SITE]);
    await database.pool.query(`delete from creator_rights where ref like $1`, [`${SITE}:%`]);
    await database.pool.query(`delete from "user" where id = $1`, [SITE]);
    await database.pool.end();
  });

  it("refreshes a site: stores, skips the unchanged, ends the vanished, and matches by ref", async () => {
    const db = database.db;
    const t0 = new Date("2026-12-01T05:00:00Z");
    const pages = new Map<string, CampaignRecord | null>([
      ["a", record(["twitch:channel:lauren"])],
      ["b", record(["youtube:video:vid1", "youtube:channel:UCb"])],
      ["c", record(["youtube:channel:UCc"], "paused")],
      ["broken", null],
    ]);
    let listed: CampaignListing[] = ["a", "b", "c", "broken"].map((id) => ({ externalId: id, url: `https://example.test/${id}`, modifiedAt: t0 }));
    const { site, reads } = fakeSite(pages, () => listed);
    const signal = new AbortController().signal;

    const first = await refreshSite(
      db,
      site,
      async () => "",
      async (links) => [...links],
      log,
      { now: t0, signal, delayMs: 0 },
    );
    assert.deepEqual(first, { listed: 4, read: 4, stored: 3, unreadable: 1, failed: 0, ended: 0 });

    const deps = providerDeps({ ai: {} as Services["ai"], database, media: {} as Services["media"] }, log);
    const byChannel = await deps.campaignsFor(["twitch:channel:lauren"]);
    assert.deepEqual(
      byChannel.map((c) => [c.title, c.matched, c.siteLabel === SITE || c.siteLabel === "Test Rewards"]),
      [["Clip my streams", "channel", true]],
    );
    const both = await deps.campaignsFor(["youtube:video:vid1", "youtube:channel:UCb"]);
    assert.deepEqual(
      both.map((c) => c.matched),
      ["video"],
      "one campaign naming the video and its channel is one match, as the video",
    );
    assert.deepEqual(await deps.campaignsFor(["youtube:channel:UCc"]), [], "a paused campaign is not an invitation");

    // next day: a unchanged, b changed (now names another channel), c gone, broken still unreadable
    const t1 = new Date(t0.getTime() + day);
    pages.set("b", record(["youtube:channel:UCnew"]));
    listed = [
      { externalId: "a", url: "https://example.test/a", modifiedAt: t0 },
      { externalId: "b", url: "https://example.test/b", modifiedAt: t1 },
      { externalId: "broken", url: "https://example.test/broken", modifiedAt: t0 },
    ];
    reads.length = 0;
    const second = await refreshSite(
      db,
      site,
      async () => "",
      async (links) => [...links],
      log,
      { now: t1, signal, delayMs: 0 },
    );
    assert.deepEqual(reads, ["b", "broken"], "the unchanged campaign is not read again; the unreadable one is");
    assert.equal(second.ended, 1);
    assert.deepEqual(await deps.campaignsFor(["youtube:video:vid1"]), [], "refs are replaced when a campaign changes");
    assert.equal((await deps.campaignsFor(["youtube:channel:UCnew"])).length, 1);

    // long after it ended, c is purged
    const purged = await purgeRights(db, new Date(t1.getTime() + 181 * day));
    assert.ok(purged.campaigns >= 1);
    const left = await database.pool.query(`select id from rights_campaigns where site = $1 order by id`, [SITE]);
    assert.deepEqual(
      left.rows.map((r: { id: string }) => r.id),
      [`${SITE}:a`, `${SITE}:b`],
    );
  });

  it("keeps creator answers per channel and provider; an older look never overwrites a newer one", async () => {
    const deps = providerDeps({ ai: {} as Services["ai"], database, media: {} as Services["media"] }, log);
    const ref = `${SITE}:channel:x`;
    const newer = { signals: [{ stance: "allows" }], checkedAt: new Date("2026-12-02T00:00:00Z"), expiresAt: new Date("2026-12-09T00:00:00Z") };
    const older = { signals: [], checkedAt: new Date("2026-12-01T00:00:00Z"), expiresAt: new Date("2026-12-08T00:00:00Z") };
    await deps.creatorCache.put(ref, "about", newer);
    await deps.creatorCache.put(ref, "about", older);
    assert.deepEqual(await deps.creatorCache.get(ref, "about"), newer);
    assert.equal(await deps.creatorCache.get(ref, "other"), null);
    const purged = await purgeRights(database.db, new Date("2027-02-01T00:00:00Z"));
    assert.ok(purged.creators >= 1);
    assert.equal(await deps.creatorCache.get(ref, "about"), null);
  });

  it("keeps an account's dismissal per channel, across its projects", async () => {
    await database.pool.query(`insert into "user" (id, name, email) values ($1, 'Rights', $2)`, [SITE, `${SITE}@example.test`]);
    const rights = {
      version: 2,
      checkedAt: "2026-12-01T00:00:00.000Z",
      videoId: "v",
      verdict: "forbids",
      signals: [{ provider: "channel-about", stance: "forbids", strength: "statement", summary: "s", quote: "no reuploads", explicit: true }],
      sources: [{ provider: "channel-about", status: "ok", found: 1 }],
      channelRef: `${SITE}:channel:me`,
    };
    const one = { id: "p1", userId: SITE, sourceMeta: { rights } };
    const two = { id: "p2", userId: SITE, sourceMeta: { rights: { ...rights, videoId: "w" } } };
    assert.equal((await projectClipRights(database.db, one))?.dismissed, null);
    assert.equal(await setClipRightsDismissal(database.db, one, "own"), true);
    assert.equal(await setClipRightsDismissal(database.db, one, "own"), false, "the same answer again changes nothing");
    assert.equal((await projectClipRights(database.db, two))?.dismissed, "own", "the channel's other projects are covered");
    await setClipRightsDismissal(database.db, two, null);
    assert.equal((await projectClipRights(database.db, one))?.dismissed, null);
    assert.equal(await projectClipRights(database.db, { ...one, sourceMeta: {} }), null, "no report, no notice");
  });
});
