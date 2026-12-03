/**
 * The retention policy's numbers and dates (retention-policy.ts): precedence, and when an item goes with and
 * without notice. The sweep's SQL (retention.ts `dueSql` / `noticeSql`) follows the same formulas; the stack test
 * retention-sweep.test.ts checks it against a database.  node --import tsx --test test/retention-policy.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { addDays, addHours } from "date-fns";
import { expiresAt, needsNotice, noticeCovers, projectActivity, removableNow, retentionOn, retentionPolicyOf } from "../src/retention-policy.js";

const instance = { SOURCE_RETENTION_DAYS: 14, CLIP_RETENTION_DAYS: 30, PROJECT_RETENTION_DAYS: 0, RETENTION_NOTICE_DAYS: 3 };
const t0 = new Date("2026-01-01T00:00:00Z");

describe("retention policy", () => {
  it("takes the plan's number where it sets one, else the instance's", () => {
    const p = retentionPolicyOf(instance, { CLIP_RETENTION_DAYS: 60, PROJECT_RETENTION_DAYS: 0 });
    assert.deepEqual(p.days, { SOURCE_RETENTION_DAYS: 14, CLIP_RETENTION_DAYS: 60, PROJECT_RETENTION_DAYS: 0 });
    assert.deepEqual(p.source, { SOURCE_RETENTION_DAYS: "instance", CLIP_RETENTION_DAYS: "plan", PROJECT_RETENTION_DAYS: "plan" });
    assert.equal(p.noticeDays, 3);
    assert.deepEqual(retentionPolicyOf(instance, null).days, { SOURCE_RETENTION_DAYS: 14, CLIP_RETENTION_DAYS: 30, PROJECT_RETENTION_DAYS: 0 });
    assert.equal(retentionOn({ SOURCE_RETENTION_DAYS: 0, CLIP_RETENTION_DAYS: 0, PROJECT_RETENTION_DAYS: 0 }), false);
    assert.equal(retentionOn(p.days), true);
  });

  it("a project's activity is its last change or the last edit of a live clip, whichever is later", () => {
    assert.equal(projectActivity(t0, []).getTime(), t0.getTime());
    const edited = addDays(t0, 5);
    assert.equal(
      projectActivity(t0, [
        { editedAt: edited, deletedAt: null },
        { editedAt: null, deletedAt: null },
      ]).getTime(),
      edited.getTime(),
    );
    // a deleted clip's edit does not count; an edit older than the project's own change does not move it back
    assert.equal(projectActivity(t0, [{ editedAt: edited, deletedAt: addDays(t0, 6) }]).getTime(), t0.getTime());
    assert.equal(projectActivity(edited, [{ editedAt: t0, deletedAt: null }]).getTime(), edited.getTime());
  });

  it("0 days keeps forever", () => {
    assert.equal(expiresAt(t0, 0, 3, null, addDays(t0, 1000)), null);
    assert.equal(removableNow(t0, 0, 0, null, addDays(t0, 1000)), false);
    assert.equal(needsNotice(t0, 0, 3, null, addDays(t0, 1000)), false);
  });

  it("without notice, an item goes on its due day", () => {
    assert.equal(expiresAt(t0, 14, 0, null, t0)?.toISOString(), addDays(t0, 14).toISOString());
    assert.equal(removableNow(t0, 14, 0, null, addDays(t0, 13)), false);
    assert.equal(removableNow(t0, 14, 0, null, addDays(t0, 14)), true);
    assert.equal(needsNotice(t0, 14, 0, null, addDays(t0, 14)), false);
  });

  it("with notice, an item is announced inside its window and goes notice-days after the announcement", () => {
    const N = 3;
    // before the window: nothing to say, it goes when due
    assert.equal(needsNotice(t0, 14, N, null, addDays(t0, 10)), false);
    assert.equal(expiresAt(t0, 14, N, null, addDays(t0, 10))?.toISOString(), addDays(t0, 14).toISOString());
    // the window opens 3 days before the due day
    const sent = addDays(t0, 11);
    assert.equal(needsNotice(t0, 14, N, null, sent), true);
    assert.equal(noticeCovers(t0, 14, N, sent), true);
    assert.equal(needsNotice(t0, 14, N, sent, addHours(sent, 1)), false);
    assert.equal(expiresAt(t0, 14, N, sent, sent)?.toISOString(), addDays(sent, 3).toISOString());
    assert.equal(removableNow(t0, 14, N, sent, addDays(t0, 13)), false);
    assert.equal(removableNow(t0, 14, N, sent, addDays(t0, 14)), true);
  });

  it("never removes without the notice days, even long past due (a lowered number, a sweep that was down)", () => {
    const N = 3;
    const now = addDays(t0, 100);
    assert.equal(removableNow(t0, 14, N, null, now), false);
    assert.equal(needsNotice(t0, 14, N, null, now), true);
    assert.equal(expiresAt(t0, 14, N, null, now)?.toISOString(), addDays(now, 3).toISOString());
    // a notice sent before the item entered its window does not count for it
    const early = addDays(t0, 5);
    assert.equal(noticeCovers(t0, 14, N, early), false);
    assert.equal(removableNow(t0, 14, N, early, now), false);
    // announced now: goes three days later, not before
    assert.equal(removableNow(t0, 14, N, now, addDays(now, 2)), false);
    assert.equal(removableNow(t0, 14, N, now, addDays(now, 3)), true);
  });

  it("an edit after the notice starts the clock over and needs a new notice", () => {
    const N = 3;
    const sent = addDays(t0, 11);
    const edited = addDays(t0, 12);
    assert.equal(noticeCovers(edited, 14, N, sent), false);
    assert.equal(removableNow(edited, 14, N, sent, addDays(t0, 20)), false);
    assert.equal(needsNotice(edited, 14, N, sent, addDays(edited, 11)), true);
  });

  it("the date shown is never later than the sweep can act, nor earlier", () => {
    // every combination on a grid: removable now ⇔ the shown date has passed (once a covering notice is out)
    for (const days of [1, 2, 7, 14, 30])
      for (const N of [0, 1, 3, 7, 30])
        for (const sentDay of [null, 0, 5, 10, 13, 20, 40])
          for (const nowDay of [0, 1, 6, 13, 14, 15, 30, 45, 60]) {
            const sent = sentDay === null ? null : addDays(t0, sentDay);
            const now = addDays(t0, nowDay);
            if (sent && sent > now) continue;
            const at = expiresAt(t0, days, N, sent, now);
            const can = removableNow(t0, days, N, sent, now);
            assert.ok(at, "days > 0 always has a date");
            if (can) assert.ok(at.getTime() <= now.getTime(), `removable before its date: days=${days} N=${N} sent=${sentDay} now=${nowDay}`);
            else if (N === 0 || noticeCovers(t0, days, N, sent))
              assert.ok(at.getTime() > now.getTime(), `date passed but kept: days=${days} N=${N} sent=${sentDay} now=${nowDay}`);
          }
  });
});
