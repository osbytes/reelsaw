/**
 * The audio window a disfluency preview encodes (pipeline/cutpreview.ts previewWindow). The cut comes from the query
 * string; before, cutStart=0&cutEnd=<duration> made one request encode the whole source, unleased, and cache it.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MAX_CUT_SLACK_SEC, MAX_PREVIEW_SEC, previewWindow } from "../src/pipeline/cutpreview.js";

const flag = { start: 100, end: 100.6 };

describe("cut preview window", () => {
  it("is the flag with the pad either side", () => {
    assert.deepEqual(previewWindow(flag, 2, undefined, 600), { ws: 98, we: 102.6, cut: undefined });
  });

  it("keeps a cut near its flag as given", () => {
    const w = previewWindow(flag, 2, { start: 99.9, end: 100.7 }, 600);
    assert.deepEqual(w?.cut, { start: 99.9, end: 100.7 });
  });

  it("holds a cut from the query string to within the slack of its flag", () => {
    const w = previewWindow(flag, 2, { start: 0, end: 3600 }, 3600);
    assert.ok(w);
    assert.deepEqual(w.cut, { start: flag.start - MAX_CUT_SLACK_SEC, end: flag.end + MAX_CUT_SLACK_SEC });
    assert.ok(w.we - w.ws <= 2 * MAX_CUT_SLACK_SEC + 0.6 + 4 + 1e-9, `window ${w.ws}-${w.we}`);
  });

  it("drops a cut that does not touch the flag's neighbourhood", () => {
    assert.equal(previewWindow(flag, 2, { start: 500, end: 510 }, 600)?.cut, undefined);
  });

  it("bounds the pad and refuses a window longer than the limit", () => {
    assert.deepEqual(previewWindow(flag, 1e9, undefined, 600), { ws: 90, we: 110.6, cut: undefined });
    assert.equal(previewWindow({ start: 0, end: MAX_PREVIEW_SEC + 1 }, 2, undefined, 600), null);
  });
});
