/**
 * Cold open edits through the one clip service (clips.update, update_clip, `reelsaw update-clip`): a span is fitted or
 * refused with the reason, the suggestion is applied by name, and a bounds change that leaves the cold open outside the
 * clip removes it with an event. Postgres only. node --import tsx --test test/teaser-service.test.ts
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { lifecycleHarness } from "./lifecycle-harness.js";
import { updateClip } from "../src/clips/service.js";
import { AppError } from "../src/i18n.js";

const h = lifecycleHarness();
const notReady = await h.ready();

describe("cold open edits", { skip: notReady ?? false }, () => {
  let projectId: string;
  let clipId: string;
  const row = async () => (await h.pool.query(`select teaser, teaser_suggestion, start_sec, end_sec, render_gen from clips where id = $1`, [clipId])).rows[0];
  before(async () => {
    projectId = await h.makeProject(await h.makeUser(), "done");
    clipId = await h.makeClip(projectId, 0, "done");
    // a 60 s clip: one word every 0.5 s
    const words = Array.from({ length: 120 }, (_, i) => ({ text: `w${i}`, start: i * 0.5, end: i * 0.5 + 0.4 }));
    await h.pool.query(`update projects set duration_sec = 60 where id = $1`, [projectId]);
    await h.pool.query(`update clips set start_sec = 0, end_sec = 60, teaser_suggestion = $2 where id = $1`, [
      clipId,
      JSON.stringify({ startSec: 30, endSec: 33, reason: "payoff", agreement: 1, version: "teaser-1" }),
    ]);
    await h.pool.query(`insert into transcripts (project_id, text, words, raw_words, segments) values ($1, 'x', $2, $2, $3)`, [
      projectId,
      JSON.stringify(words),
      JSON.stringify([{ text: words.map((w) => w.text).join(" "), start: 0, end: 60 }]),
    ]);
  });
  after(() => h.cleanup());

  it("fits a span to whole words, burns it in and re-renders", async () => {
    const r = await updateClip(h.svc, null, { id: clipId, teaser: { startSec: 20.2, endSec: 23.1 } });
    assert.deepEqual(r.changed, ["teaser"]);
    assert.equal(r.needsRerender, true);
    const c = await row();
    // out to the words it touches (20.0-20.4 … 23.0-23.4), padded up to the gaps around them
    assert.deepEqual(c.teaser, { startSec: 19.9, endSec: 23.5, source: "person" });
  });

  it("refuses a span that does not fit, with the reason, and changes nothing", async () => {
    await assert.rejects(
      updateClip(h.svc, null, { id: clipId, teaser: { startSec: 20, endSec: 29 } }),
      (err: unknown) => err instanceof AppError && JSON.stringify(err).includes("clip.teaser_too_long"),
    );
    assert.equal((await row()).teaser.endSec, 23.5);
  });

  it("applies the suggestion by name, and null removes the cold open", async () => {
    await updateClip(h.svc, null, { id: clipId, teaser: "suggested", rerender: false });
    assert.equal((await row()).teaser.source, "picker");
    await updateClip(h.svc, null, { id: clipId, teaser: null, rerender: false });
    assert.equal((await row()).teaser, null);
  });

  it("removes a cold open the new bounds leave outside, with an event, and drops the stale suggestion", async () => {
    await updateClip(h.svc, null, { id: clipId, teaser: { startSec: 40, endSec: 42 }, rerender: false });
    const r = await updateClip(h.svc, null, { id: clipId, startSec: 0, endSec: 35, rerender: false });
    assert.ok(r.changed.includes("teaser"));
    const c = await row();
    assert.equal(c.teaser, null);
    assert.equal(await h.eventCount(projectId, "clip.teaser_removed"), 1);
    // the suggestion (30-33) still fits inside 0-35 and stays
    assert.equal(c.teaser_suggestion.startSec, 30);
    await updateClip(h.svc, null, { id: clipId, startSec: 0, endSec: 25, rerender: false });
    assert.equal((await row()).teaser_suggestion, null);
  });

  it("removing the cold open in the same edit as new bounds is not reported as dropped", async () => {
    await updateClip(h.svc, null, { id: clipId, startSec: 0, endSec: 60, teaser: { startSec: 40, endSec: 42 }, rerender: false });
    const before = await h.eventCount(projectId, "clip.teaser_removed");
    await updateClip(h.svc, null, { id: clipId, startSec: 0, endSec: 35, teaser: null, rerender: false });
    assert.equal((await row()).teaser, null);
    assert.equal(await h.eventCount(projectId, "clip.teaser_removed"), before);
  });
});
