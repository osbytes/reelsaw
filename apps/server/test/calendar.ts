/**
 * Room in a calendar period, for tests of the limits that count by one: changes a minute (`checkRequestRate`) and
 * source minutes a day or a month (`minutesToday`, `periodFor`). Usage written just before the turn of the period and
 * read just after it counts as zero, so such a test fails whenever the clock turns while it runs.
 * Kept out of helpers.ts, which marks a test as needing the stack.
 */
import { setTimeout as sleep } from "node:timers/promises";

export type Period = "minute" | "day" | "month";

/** Milliseconds from `now` to the end of its UTC minute, day or month. */
export function msLeftIn(period: Period, now: Date): number {
  const [y, m, d] = [now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()];
  const end = {
    minute: Date.UTC(y, m, d, now.getUTCHours(), now.getUTCMinutes() + 1),
    day: Date.UTC(y, m, d + 1),
    month: Date.UTC(y, m + 1, 1),
  }[period];
  return end - now.getTime();
}

/**
 * Call right before the first use a limit counts: waits for the next period when this one (by the database's clock)
 * ends within `seconds`. Write the usage at `now()` or later after it, never backdated: the period may have just begun.
 */
export async function roomInPeriod(pool: { query(sql: string): Promise<{ rows: Array<{ now: Date }> }> }, period: Period, seconds = 10): Promise<void> {
  const { rows } = await pool.query("select now() as now");
  const left = msLeftIn(period, rows[0]?.now ?? new Date());
  if (left < seconds * 1000) await sleep(left + 100);
}
