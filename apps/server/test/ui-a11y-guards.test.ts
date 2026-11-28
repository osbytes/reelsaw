/**
 * Accessibility fixes the browser ratchet (apps/web/e2e/a11y.spec.ts) does not reach: it runs signed in, on the main
 * screens, against a running stack. Read as source, like the other web checks here.
 * - Sign-in, reset and must-change-password: each field's label names its input (htmlFor/id), and errors are
 *   announced (role="alert", or a live region).
 * - New project: the file input is visually hidden, not display:none, so the keyboard reaches it.
 * - Marketing site: every looping demo clip and the self-advancing tabs obey a pause button (WCAG 2.2.2), not only
 *   prefers-reduced-motion.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const root = path.join(import.meta.dirname, "..", "..", "..");
const read = (p: string) => fs.readFileSync(path.join(root, p), "utf8");

/** each <label className="label" …> with the first <input that follows it */
function labelledFields(src: string): Array<{ label: string; input: string }> {
  const out: Array<{ label: string; input: string }> = [];
  for (const m of src.matchAll(/<label className="label"[^>]*>/g)) {
    const rest = src.slice(m.index);
    const input = /<input\b[^>]*?(\/>|>)/s.exec(rest);
    assert.ok(input, `no input after ${m[0]}`);
    out.push({ label: m[0], input: input[0] });
  }
  return out;
}

describe("auth forms", () => {
  for (const page of ["Login", "ResetPassword", "MustChangePassword"]) {
    it(`${page}: every label names its input`, () => {
      const fields = labelledFields(read(`apps/web/src/pages/${page}.tsx`));
      assert.ok(fields.length >= 2);
      for (const { label, input } of fields) {
        const id = /htmlFor="([^"]+)"/.exec(label)?.[1];
        assert.ok(id, `label without htmlFor: ${label}`);
        assert.match(input, new RegExp(`\\bid="${id}"`), `input for ${id}`);
      }
    });
  }
  it("errors are announced", () => {
    assert.match(read("apps/web/src/pages/Login.tsx"), /role=\{error \? "alert" : "status"\}/);
    assert.match(read("apps/web/src/pages/MustChangePassword.tsx"), /role=\{save\.error \? "alert" : "status"\}/);
    assert.match(read("apps/web/src/pages/ResetPassword.tsx"), /aria-live=\{tone === "err" \? "assertive" : "polite"\}/);
  });
});

describe("new project upload", () => {
  it("the file input is reachable by keyboard and its box shows focus", () => {
    const src = read("apps/web/src/pages/NewProject.tsx");
    const input = /<input[^>]*type="file"[^>]*>/.exec(src)?.[0];
    assert.ok(input);
    assert.doesNotMatch(input, /className="hidden"/);
    assert.match(input, /className="sr-only"/);
    assert.match(src, /focus-within:outline-acc/);
  });
});

describe("marketing site motion", () => {
  it("reduced motion includes the visitor's pause, and every moving section offers the pause button", () => {
    const loop = read("website/components/loop-video.tsx");
    assert.match(loop, /return reduced \|\| paused;/);
    assert.match(loop, /const live = play && visible && !reduced;/);
    for (const c of ["hero-reel", "clip-strip", "feature-tabs"]) assert.match(read(`website/components/${c}.tsx`), /<MotionToggle\b/, c);
    // the tabs' auto-advance stops on the same flag
    assert.match(read("website/components/feature-tabs.tsx"), /if \(touched \|\| reduced \|\| !visible\) return;/);
  });
});
