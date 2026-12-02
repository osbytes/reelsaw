/**
 * Clip rights (src/rights/): the verdict, the licence reading, the quote check, the runner's best effort (a provider
 * that throws or hangs is reported failed while the others still count), the per-channel cache, refs, the Content
 * Rewards reader and the campaign signal. The database side is clip-rights-db.test.ts.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { pino } from "pino";
import { collectRights } from "../src/rights/collect.js";
import { parseCampaignPage, parseSitemap } from "../src/rights/campaigns/content-rewards.js";
import { listingsToRead } from "../src/rights/campaigns/refresh.js";
import { campaignSignal } from "../src/rights/providers/campaign-listing.js";
import { quotedFrom } from "../src/rights/providers/creator-statement.js";
import { licenseSignal, platformLicense } from "../src/rights/providers/platform-license.js";
import { refsFromLookup } from "../src/rights/campaigns/resolve.js";
import { linksIn, refsFromInfo, refsFromUrl, siteOf } from "../src/rights/refs.js";
import { clipRightsNotice, type RightsReport } from "@reelsaw/shared";
import { RIGHTS_VERSION, sourceFacts, summarize, type CreatorCache, type CreatorEntry, type ProviderDeps, type RightsProvider } from "../src/rights/signals.js";

/** A creator cache in memory. */
function memoryCache() {
  const rows = new Map<string, CreatorEntry>();
  const cache: CreatorCache = {
    get: async (ref, provider) => rows.get(`${ref}|${provider}`) ?? null,
    put: async (ref, provider, entry) => {
      rows.set(`${ref}|${provider}`, entry);
    },
  };
  return { cache, rows };
}

const deps: ProviderDeps = {
  languageModel: () => Promise.reject(new Error("no model in this test")),
  log: pino({ level: "silent" }),
  campaignsFor: async () => [],
  channelText: async () => null,
  creatorCache: memoryCache().cache,
};
const facts = sourceFacts({ videoId: "v1", license: "Creative Commons Attribution license (reuse allowed)", description: "hi" }, "https://youtu.be/v1");
const now = new Date("2026-12-01T00:00:00Z");

describe("summarize", () => {
  it("says unstated when nothing was found, never allows", () => assert.equal(summarize([]), "unstated"));
  it("keeps disagreement as mixed", () => assert.equal(summarize([{ stance: "allows" }, { stance: "forbids" }]), "mixed"));
  it("forbids when only forbids", () => assert.equal(summarize([{ stance: "forbids" }]), "forbids"));
});

describe("licenseSignal", () => {
  it("reads YouTube's CC BY as allowed with credit", () => {
    const s = licenseSignal("Creative Commons Attribution license (reuse allowed)", null);
    assert.equal(s?.stance, "allows");
    assert.match(s?.conditions ?? "", /credit/);
  });
  it("says nothing for the standard licence", () => assert.equal(licenseSignal("Standard YouTube License", null), null));
  it("forbids clips under NoDerivs", () => assert.equal(licenseSignal("Creative Commons Attribution-NoDerivs", null)?.stance, "forbids"));
  it("keeps NonCommercial as a condition", () => assert.match(licenseSignal("CC BY-NC 4.0", null)?.conditions ?? "", /commercial/));
});

describe("quotedFrom", () => {
  it("accepts the creator's words with other spacing and case", () => assert.ok(quotedFrom("Feel free\n to CLIP this stream!", "feel free to clip this")));
  it("drops a paraphrase", () => assert.ok(!quotedFrom("Feel free to clip this stream", "clipping is allowed")));
  it("drops a quote too short to mean anything", () => assert.ok(!quotedFrom("clip it", "clip")));
});

describe("collectRights", () => {
  it("keeps the other providers' signals when one throws and one hangs", async () => {
    const throws: RightsProvider = { id: "throws", applies: () => true, collect: () => Promise.reject(new Error("site down")) };
    // ignores its signal; the ref'd timer keeps the test process up (AbortSignal.timeout alone does not)
    const hangs: RightsProvider = { id: "hangs", applies: () => true, collect: () => new Promise((resolve) => setTimeout(() => resolve([]), 500)) };
    const off: RightsProvider = { id: "off", applies: () => false, collect: () => Promise.resolve([]) };
    const r = await collectRights([platformLicense, throws, hangs, off], facts, deps, { now, timeoutMs: 50 });
    assert.equal(r.verdict, "allows");
    assert.equal(r.videoId, "v1");
    assert.deepEqual(
      r.signals.map((s) => s.provider),
      ["platform-license"],
    );
    assert.deepEqual(r.sources, [
      { provider: "platform-license", status: "ok", found: 1 },
      { provider: "throws", status: "failed", reason: "site down" },
      { provider: "hangs", status: "failed", reason: "timed out" },
      { provider: "off", status: "skipped" },
    ]);
  });
  it("ranks a licence above a statement", async () => {
    const said: RightsProvider = {
      id: "said",
      applies: () => true,
      collect: async () => [{ stance: "forbids", strength: "statement", summary: "no reuploads", quote: "no reuploads please" }],
    };
    const r = await collectRights([said, platformLicense], facts, deps, { now, timeoutMs: 50 });
    assert.deepEqual(
      r.signals.map((s) => s.strength),
      ["license", "statement"],
    );
    assert.equal(r.verdict, "mixed");
  });
  it("stops when the job is stopped instead of storing a partial report", async () => {
    const stop = new AbortController();
    stop.abort();
    await assert.rejects(collectRights([platformLicense], facts, deps, { now, timeoutMs: 50, signal: stop.signal }));
  });
  it("gives a provider that calls the model the model's deadline (a self-hosted one may have to load first)", async () => {
    const slow = (usesModel: boolean): RightsProvider => ({
      id: usesModel ? "model" : "plain",
      usesModel,
      applies: () => true,
      collect: () => new Promise((resolve) => setTimeout(() => resolve([]), 150)),
    });
    const r = await collectRights([slow(true), slow(false)], facts, deps, { now, timeoutMs: 50, modelTimeoutMs: 1000 });
    assert.deepEqual(r.sources, [
      { provider: "model", status: "ok", found: 0 },
      { provider: "plain", status: "failed", reason: "timed out" },
    ]);
  });
});

describe("sourceFacts", () => {
  it("reads what ingest stored and nulls what is missing or mistyped", () => {
    assert.deepEqual(sourceFacts({ uploader: 3, channel_url: "https://youtube.com/@x" }, null), {
      url: null,
      extractor: null,
      videoId: null,
      channelUrl: "https://youtube.com/@x",
      channelId: null,
      uploaderId: null,
      title: null,
      uploader: null,
      license: null,
      description: null,
      videoRef: null,
      channelRefs: ["youtube:handle:@x"],
    });
  });
});

describe("the creator cache", () => {
  const ytFacts = sourceFacts(
    { extractor: "Youtube", videoId: "abc", channel_id: "UC123", uploader_id: "@Maker", channel_url: "https://www.youtube.com/channel/UC123" },
    null,
  );
  /** A creator-level provider that counts its looks. */
  function about(found: number) {
    const state = { looks: 0 };
    const provider: RightsProvider = {
      id: "about",
      creator: { ttlMs: 60_000 },
      applies: () => true,
      collect: async () => {
        state.looks++;
        return Array.from({ length: found }, () => ({
          stance: "allows" as const,
          strength: "statement" as const,
          summary: "clip away",
          quote: "clip my streams",
        }));
      },
    };
    return { provider, state };
  }

  it("keeps the answer per channel and reuses it for the next video until it expires", async () => {
    const mem = memoryCache();
    const { provider, state } = about(1);
    const d = { ...deps, creatorCache: mem.cache };
    const first = await collectRights([provider], ytFacts, d, { now, timeoutMs: 50 });
    assert.equal(first.verdict, "allows");
    assert.ok(mem.rows.has(`youtube:channel:UC123|about@${RIGHTS_VERSION}`), "keyed by the channel id, the strongest ref");
    const later = new Date(now.getTime() + 1000);
    const second = await collectRights([provider], { ...ytFacts, videoRef: "youtube:video:other" }, d, { now: later, timeoutMs: 50 });
    assert.equal(state.looks, 1);
    assert.deepEqual(second.sources, [{ provider: "about", status: "ok", found: 1, cached: true, checkedAt: now.toISOString() }]);
    assert.equal(second.signals[0]?.provider, "about");
    await collectRights([provider], ytFacts, d, { now: new Date(now.getTime() + 120_000), timeoutMs: 50 });
    assert.equal(state.looks, 2, "an expired answer is looked up again");
  });
  it("caches nothing-found too, and never a failure", async () => {
    const mem = memoryCache();
    const d = { ...deps, creatorCache: mem.cache };
    await collectRights([about(0).provider], ytFacts, d, { now, timeoutMs: 50 });
    assert.deepEqual(mem.rows.get(`youtube:channel:UC123|about@${RIGHTS_VERSION}`)?.signals, []);
    const broken: RightsProvider = { id: "broken", creator: { ttlMs: 60_000 }, applies: () => true, collect: () => Promise.reject(new Error("down")) };
    await collectRights([broken], ytFacts, d, { now, timeoutMs: 50 });
    assert.ok(!mem.rows.has(`youtube:channel:UC123|broken@${RIGHTS_VERSION}`));
  });
  it("looks again when the cache cannot be read", async () => {
    const { provider, state } = about(1);
    const d = { ...deps, creatorCache: { get: () => Promise.reject(new Error("db down")), put: async () => {} } };
    const r = await collectRights([provider], ytFacts, d, { now, timeoutMs: 50 });
    assert.equal(state.looks, 1);
    assert.equal(r.verdict, "allows");
  });
});

describe("refs", () => {
  it("spells channels and videos one way across link shapes", () => {
    assert.deepEqual(refsFromUrl("https://www.youtube.com/watch?v=abc&t=3"), ["youtube:video:abc"]);
    assert.deepEqual(refsFromUrl("https://youtu.be/abc"), ["youtube:video:abc"]);
    assert.deepEqual(refsFromUrl("https://youtube.com/shorts/abc"), ["youtube:video:abc"]);
    assert.deepEqual(refsFromUrl("https://www.youtube.com/@SomeOne/videos"), ["youtube:handle:@someone"]);
    assert.deepEqual(refsFromUrl("https://www.youtube.com/channel/UCxY"), ["youtube:channel:UCxY"]);
    assert.deepEqual(refsFromUrl("https://www.twitch.tv/LaurenHamdenn"), ["twitch:channel:laurenhamdenn"]);
    assert.deepEqual(refsFromUrl("https://www.twitch.tv/videos/123"), ["twitch:video:123"]);
    assert.deepEqual(refsFromUrl("https://kick.com/Streamer"), ["kick:channel:streamer"]);
    assert.deepEqual(refsFromUrl("https://www.tiktok.com/@clips/video/1"), ["tiktok:handle:@clips"]);
    assert.deepEqual(refsFromUrl("https://reachclipping.com/Sisters"), []);
    assert.deepEqual(refsFromUrl("not a url"), []);
  });
  it("finds the links in a brief, trailing punctuation aside", () => {
    assert.deepEqual(linksIn("Content to clip: https://www.twitch.tv/laurenhamdenn.\nRULES: https://reachclipping.com/Sisters (and https://youtu.be/xyz)"), [
      "https://www.twitch.tv/laurenhamdenn",
      "https://reachclipping.com/Sisters",
      "https://youtu.be/xyz",
    ]);
  });
  it("names a source by its video and every spelling of its channel", () => {
    assert.deepEqual(
      refsFromInfo({
        url: "https://www.youtube.com/watch?v=abc",
        extractor: "Youtube",
        videoId: "abc",
        channelUrl: "https://www.youtube.com/channel/UC1",
        channelId: "UC1",
        uploaderId: "@Maker",
      }),
      { video: "youtube:video:abc", channels: ["youtube:channel:UC1", "youtube:handle:@maker"] },
    );
    assert.deepEqual(
      refsFromInfo({ url: "https://www.twitch.tv/videos/9", extractor: "TwitchVod", videoId: "v9", channelUrl: null, channelId: null, uploaderId: "Lauren" }),
      {
        video: "twitch:video:v9",
        channels: ["twitch:channel:lauren"],
      },
    );
  });
});

describe("yt-dlp refs", () => {
  it("names a site by its registrable domain", () => {
    assert.equal(siteOf("https://m.youtube.com/watch?v=a"), "youtube");
    assert.equal(siteOf("https://youtu.be/a"), "youtube");
    assert.equal(siteOf("https://clips.twitch.tv/x"), "twitch");
    assert.equal(siteOf("https://www.bbc.co.uk/iplayer"), "bbc");
    assert.equal(siteOf("nope"), null);
  });
  it("resolves a channel page to its id and handle, so a handle link meets the source's channel id", () => {
    const json = JSON.stringify({
      _type: "playlist",
      id: "UCGHB",
      extractor_key: "YoutubeTab",
      webpage_url: "https://www.youtube.com/@TJRTrades",
      channel_id: "UCGHB",
      channel_url: "https://www.youtube.com/channel/UCGHB",
      uploader_id: "@TJRTrades",
    });
    assert.deepEqual(refsFromLookup(`[info] ok\n${json}\n`, "https://youtube.com/@tjrtrades"), ["youtube:channel:UCGHB", "youtube:handle:@tjrtrades"]);
    const source = refsFromInfo({
      url: "https://www.youtube.com/watch?v=v1",
      extractor: "Youtube",
      videoId: "v1",
      channelUrl: null,
      channelId: "UCGHB",
      uploaderId: null,
    });
    assert.ok(source.channels.includes("youtube:channel:UCGHB"));
  });
  it("covers a site with no code of its own", () =>
    assert.deepEqual(
      refsFromInfo({
        url: "https://rumble.com/v4abc-x.html",
        extractor: "Rumble",
        videoId: "v4abc",
        channelUrl: "https://rumble.com/c/Maker",
        channelId: "Maker",
        uploaderId: null,
      }),
      { video: "rumble:video:v4abc", channels: ["rumble:channel:Maker"] },
    ));
  it("gives null for output that holds no answer", () => {
    assert.equal(refsFromLookup("ERROR: nope", "x"), null);
    assert.equal(refsFromLookup("{broken", "x"), null);
  });
});

describe("clipRightsNotice", () => {
  const report = (signals: RightsReport["signals"], extra: Partial<RightsReport> = {}): RightsReport => ({
    version: RIGHTS_VERSION,
    checkedAt: "2026-12-01T00:00:00.000Z",
    videoId: "v",
    verdict: summarize(signals),
    signals,
    sources: [{ provider: "p", status: "ok", found: signals.length }],
    channelRef: "youtube:channel:UC1",
    ...extra,
  });
  const license = { provider: "platform-license", stance: "allows" as const, strength: "license" as const, summary: "CC BY", license: "CC BY" };
  const vague = {
    provider: "creator-statement",
    stance: "allows" as const,
    strength: "statement" as const,
    summary: "s",
    quote: "share this video!",
    explicit: false,
  };
  const plain = { ...vague, quote: "feel free to clip my streams", explicit: true };
  const no = { provider: "channel-about", stance: "forbids" as const, strength: "statement" as const, summary: "s", quote: "no reuploads", explicit: true };

  it("shows a clear answer, strongest first", () => {
    const n = clipRightsNotice(report([plain, license]));
    assert.equal(n?.stance, "allows");
    assert.deepEqual(
      n?.signals.map((s) => s.strength),
      ["license", "statement"],
    );
    assert.equal(n?.channelRef, "youtube:channel:UC1");
    assert.equal(clipRightsNotice(report([no]))?.stance, "forbids");
  });
  it("shows nothing in a gray area", () => {
    assert.equal(clipRightsNotice(report([license, no])), null, "sources disagree");
    assert.equal(clipRightsNotice(report([])), null, "nothing found");
    assert.equal(clipRightsNotice(report([vague])), null, "only vague words");
    assert.equal(clipRightsNotice(report([license, { ...no, explicit: false }])), null, "a vague refusal still makes it unclear");
    assert.equal(clipRightsNotice(report([license], { sources: [{ provider: "x", status: "failed", reason: "down" }] })), null, "a source could not be read");
    assert.equal(clipRightsNotice({ not: "a report" }), null);
  });
  it("keeps only the confident signals, and carries the owner's dismissal", () => {
    const n = clipRightsNotice(report([license, vague]), "own");
    assert.deepEqual(
      n?.signals.map((s) => s.provider),
      ["platform-license"],
    );
    assert.equal(n?.dismissed, "own");
  });
});

describe("Content Rewards", () => {
  const id = "dd617572-f0f7-4754-8df5-4c0deb81763a";
  const other = "ee617572-f0f7-4754-8df5-4c0deb81763a";
  const entry = (view: string, data: unknown) => ({ dehydratedAt: 1, state: { data, status: "success" }, queryKey: ["campaigns", view, id] });
  const detail = {
    id,
    name: "$$5,000 Clipping Campaign",
    status: "active",
    description: "Clip content of Lauren.\nContent to clip: https://www.twitch.tv/laurenhamdenn\n\nRULES: https://example.com/rules",
    organization: { name: "Reach", verified: true },
    configuration: { payoutModel: [{ platform: "instagram", rate: 150, maxPayout: 25000 }] },
  };
  const rsc = `5:["$","$L2",null,{"state":{"queries":[${JSON.stringify(entry("discover-card", { name: "not this one" }))},${JSON.stringify(entry("detail", detail))}]}}]\n`;
  const cut = Math.floor(rsc.length / 2);
  // the payload streams in several chunks, each a JS string literal
  const page = `<html><script>self.__next_f.push([1,${JSON.stringify(rsc.slice(0, cut))}])</script><script>self.__next_f.push([1,${JSON.stringify(rsc.slice(cut))}])</script></html>`;

  it("reads the campaign from the page's query cache", () => {
    assert.deepEqual(parseCampaignPage(page, id), {
      title: "$5,000 Clipping Campaign",
      organization: "Reach",
      status: "active",
      platforms: ["instagram"],
      payouts: [{ platform: "instagram", centsPer1kViews: 150, currency: "USD" }],
      links: ["https://www.twitch.tv/laurenhamdenn", "https://example.com/rules"],
    });
  });
  it("gives null for a page without that campaign, rather than a wrong one", () => {
    assert.equal(parseCampaignPage(page, other), null);
    assert.equal(parseCampaignPage("<html>a redesign</html>", id), null);
  });
  it("lists campaigns from the sitemap with their lastmod", () => {
    const xml = `<urlset><url><loc>https://contentrewards.com/articles/x</loc></url><url><loc>https://contentrewards.com/c/campaigns/${id}</loc><lastmod>2026-12-01T17:02:13.000Z</lastmod></url><url><loc>https://contentrewards.com/c/campaigns/${other}</loc></url></urlset>`;
    assert.deepEqual(parseSitemap(xml), [
      { externalId: id, url: `https://contentrewards.com/c/campaigns/${id}`, modifiedAt: new Date("2026-12-01T17:02:13.000Z") },
      { externalId: other, url: `https://contentrewards.com/c/campaigns/${other}`, modifiedAt: null },
    ]);
  });
});

describe("listingsToRead", () => {
  const at = (iso: string) => new Date(iso);
  const listings = [
    { externalId: "same", url: "u1", modifiedAt: at("2026-11-01") },
    { externalId: "changed", url: "u2", modifiedAt: at("2026-11-20") },
    { externalId: "new", url: "u3", modifiedAt: at("2026-11-30") },
    { externalId: "undated", url: "u4", modifiedAt: null },
  ];
  const known = new Map([
    ["same", at("2026-11-01")],
    ["changed", at("2026-11-10")],
    ["undated", at("2026-11-10")],
  ]);
  it("reads new, changed and undated listings, newest first", () =>
    assert.deepEqual(
      listingsToRead(listings, known, 10).map((l) => l.externalId),
      ["new", "changed", "undated"],
    ));
  it("stops at the cap", () =>
    assert.deepEqual(
      listingsToRead(listings, known, 1).map((l) => l.externalId),
      ["new"],
    ));
});

describe("campaignSignal", () => {
  it("says who runs it, what it names, and its terms", () => {
    const s = campaignSignal({
      site: "content-rewards",
      siteLabel: "Content Rewards",
      url: "https://contentrewards.com/c/campaigns/x",
      title: "GTA 6 Clipping",
      organization: "Reach",
      platforms: ["instagram"],
      payouts: [{ platform: "instagram", centsPer1kViews: 150, currency: "USD" }],
      matched: "channel",
    });
    assert.equal(s.stance, "allows");
    assert.equal(s.strength, "listing");
    assert.match(s.summary, /by Reach on Content Rewards names this channel/);
    assert.match(s.conditions ?? "", /\$1\.50 per 1,000 views on instagram/);
  });
});
