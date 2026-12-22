/**
 * A test that uses up a limit counted per calendar minute, day or month makes room in that period first
 * (`roomInPeriod`, test/calendar.ts), and does not backdate the usage. Without it the test fails when the clock turns
 * while it runs: "refuses the fourth change in a minute" began at 15:32:59.8, its requests landed in two minutes, and
 * nothing was refused. Scans the tests for the ways usage is written: a source_usage row, `recordSourceDuration`, or
 * a changes-a-minute cap that is on.
 * node --import tsx --test test/calendar-guard.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { msLeftIn } from "./calendar.js";

/** The limits that count by calendar period; the others count a trailing window or a total. */
const CALENDAR_LIMIT = /MAX_REQUESTS_PER_MINUTE|MAX_SOURCE_MINUTES_PER_(?:DAY|MONTH)/;
const WRITES_USAGE = /insert into source_usage|recordSourceDuration\(|MAX_REQUESTS_PER_MINUTE: [1-9]/;
const BACKDATED = /insert into source_usage[^`]*now\(\) - /;

/** What is wrong with each test case of one file, by the case's first line. */
function problems(source: string): string[] {
  if (!CALENDAR_LIMIT.test(source)) return [];
  return source
    .split(/^(?=\s*it\()/m)
    .slice(1)
    .flatMap((block) => {
      const name = block.trim().split("\n")[0];
      if (!WRITES_USAGE.test(block)) return [];
      return [...(block.includes("await roomInPeriod(") ? [] : [`no roomInPeriod: ${name}`]), ...(BACKDATED.test(block) ? [`backdated usage: ${name}`] : [])];
    });
}

describe("tests of calendar limits do not depend on the time they run", () => {
  it("every case that uses up a calendar limit makes room in the period first", () => {
    const bad = fs
      .readdirSync(import.meta.dirname)
      .filter((f) => f.endsWith(".test.ts") && f !== path.basename(import.meta.filename))
      .flatMap((f) => problems(fs.readFileSync(path.join(import.meta.dirname, f), "utf8")).map((p) => `${f}: ${p}`));
    assert.deepEqual(bad, [], `call roomInPeriod (test/calendar.ts) before the usage, and write it at now() or later:\n${bad.join("\n")}`);
  });

  it("catches a case without room and one with backdated usage", () => {
    const write = (at: string) => `await pool.query(\`insert into source_usage (created_at) values (${at})\`);\n`;
    const file = (body: string) => `const limits = { MAX_SOURCE_MINUTES_PER_DAY: 10 };\n  it("a", async () => {\n${body}  });\n`;
    const room = `await roomInPeriod(pool, "day");\n`;
    assert.equal(problems(file(write("now()"))).length, 1);
    assert.equal(problems(file(room + write("now() - interval '5 minutes'"))).length, 1);
    assert.deepEqual(problems(file(room + write("now()"))), []);
  });

  it("measures what is left of a UTC minute, day and month", () => {
    assert.equal(msLeftIn("minute", new Date("2026-12-22T15:32:59.825Z")), 175);
    assert.equal(msLeftIn("day", new Date("2026-12-22T23:59:58Z")), 2000);
    assert.equal(msLeftIn("month", new Date("2026-12-31T23:59:59Z")), 1000);
    assert.equal(msLeftIn("month", new Date("2028-02-28T00:00:00Z")), 2 * 86_400_000);
  });
});
