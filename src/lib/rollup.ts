// ─── Daily Rollup ────────────────────────────────────────────────────────────
// Every ten minutes the cron closes the Riyadh days that are due into D1, because
// Analytics Engine deletes raw rows after 90 days. The last 89 days fill in by
// themselves, and so does any day a tick missed. Write only: no answer of this
// Worker reads what is stored here.

import type { Env } from "@/env.ts";
import { encodeDayBreakdowns, type DayLists } from "@/lib/day-breakdowns.ts";
import { addDays, DAY_MS, dayOf, dayStart, monthsBefore } from "@/lib/day.ts";
import { writeReadFailureSignal, writeRollupLateSignal, type RollupLateSubject } from "@/lib/ops-signal.ts";
import { AnalyticsEngineQueryError, signalPermanentFailure } from "@/lib/query-failures.ts";
import { readDay, TICK_STATEMENT_LIMIT, type DayRead, type Row, type Spent } from "@/lib/rollup-read.ts";
import { recordAttempt, removeExpired, rollupState, storeDay, type DayRow } from "@/lib/rollup-store.ts";
import { SAFE_TENANT_ID } from "@/lib/utils.ts";

/** How long after its end a day is closed, so that late rows have arrived. */
const SETTLE_MS = 30 * 60 * 1000;
/** A day that began longer ago than this may have partly expired, and partial figures are never stored. */
const WINDOW_DAYS = 89;
/** How long Analytics Engine keeps a raw row. */
const RAW_DAYS = 90;
const CLOSES_PER_TICK = 3;
/** Days a tick may try, so that a day that always fails does not keep the others from closing. */
const ATTEMPTS_PER_TICK = 6;
/** A day tried this often and still open is failing, not passing. */
const STUCK_ATTEMPTS = 6;
/** Once a tick has read this many rows, its next day waits for the next tick (`limits.cpu_ms`). */
const TICK_ROWS = 30_000;
const KEEP_MONTHS = 25;
const ERASED_MARK_DAYS = 120;
const LATE_AFTER_MS = 6 * 60 * 60 * 1000;
const EXPIRING_WITHIN_MS = 2 * DAY_MS;

/** The days that may be closed at `now`, oldest first. */
export function candidateDays(now: number): string[] {
  const earliest = now - WINDOW_DAYS * DAY_MS;
  let day = dayOf(earliest);
  if (dayStart(day) < earliest) day = addDays(day, 1);
  const newest = addDays(dayOf(now - SETTLE_MS), -1);
  const days: string[] = [];
  for (; day <= newest; day = addDays(day, 1)) days.push(day);
  return days;
}

// ─── Rows ────────────────────────────────────────────────────────────────────

/** A row without its figure is a failed read, never a zero. */
function amount(row: Row, column: string): number {
  const value = Number(row[column]);
  if (!Number.isFinite(value) || value < 0) {
    throw new AnalyticsEngineQueryError("permanent", "A rollup row lacks a figure");
  }
  return value;
}

const count = (row: Row, column: string): number => Math.round(amount(row, column));

function text(row: Row, column: string): string {
  const value = row[column];
  if (value === undefined) throw new AnalyticsEngineQueryError("permanent", "A rollup row lacks a column");
  return String(value ?? "");
}

interface Academy extends Omit<DayRow, "tenantId" | "breakdowns"> {
  lists: DayLists;
}

/** One row per academy seen by any statement, so one with only custom events is kept. */
function dayRows(read: DayRead): { rows: DayRow[]; skipped: number } {
  const academies = new Map<string, Academy>();
  let skipped = 0;
  const academyOf = (row: Row): Academy | undefined => {
    const id = text(row, "index1");
    if (!SAFE_TENANT_ID.test(id)) {
      skipped += 1;
      return undefined;
    }
    let academy = academies.get(id);
    if (academy === undefined) {
      academy = {
        views: 0,
        visitors: 0,
        timeSum: 0,
        timeCount: 0,
        lists: { pages: [], referrers: [], geo: [], devices: [], events: [] },
      };
      academies.set(id, academy);
    }
    return academy;
  };

  for (const row of read.totals) {
    const academy = academyOf(row);
    if (academy === undefined) continue;
    academy.views = count(row, "views");
    academy.visitors = count(row, "visitors");
    academy.timeSum = amount(row, "time_sum");
    academy.timeCount = count(row, "time_count");
  }
  for (const row of read.pages.rows) {
    academyOf(row)?.lists.pages.push([text(row, "blob2"), count(row, "views"), count(row, "visitors")]);
  }
  for (const row of read.referrers.rows) {
    academyOf(row)?.lists.referrers.push([
      text(row, "blob7"),
      text(row, "blob8"),
      text(row, "blob9"),
      text(row, "blob10"),
      count(row, "views"),
    ]);
  }
  for (const row of read.geo.rows) {
    academyOf(row)?.lists.geo.push([text(row, "blob4"), text(row, "blob5"), count(row, "views"), count(row, "visitors")]);
  }
  for (const row of read.devices.rows) {
    academyOf(row)?.lists.devices.push([text(row, "blob6"), count(row, "views"), count(row, "visitors")]);
  }
  for (const row of read.events.rows) {
    academyOf(row)?.lists.events.push([text(row, "blob12"), count(row, "views"), count(row, "visitors")]);
  }

  const rows = [...academies]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([tenantId, { lists, ...figures }]) => ({
      tenantId,
      ...figures,
      breakdowns: encodeDayBreakdowns(lists, {
        pages: read.pages.cut.has(tenantId) ? figures.views : undefined,
        geo: read.geo.cut.has(tenantId) ? figures.views : undefined,
      }),
    }));
  return { rows, skipped };
}

// ─── The Tick ────────────────────────────────────────────────────────────────

/** Reads and stores one day. */
async function closeDay(env: Env, db: D1Database, day: string, spent: Spent): Promise<void> {
  const startedAt = Date.now();
  const statementsBefore = spent.statements;
  const read = await readDay(env, day, spent);
  const { rows, skipped } = dayRows(read);
  if (skipped > 0) console.warn(JSON.stringify({ event: "analytics_rollup_rows_skipped", day, rows: skipped }));
  await storeDay(db, day, rows, Date.now());
  console.log(
    JSON.stringify({
      event: "analytics_rollup_day_closed",
      day,
      academies: rows.length,
      statements: spent.statements - statementsBefore,
      durationMs: Date.now() - startedAt,
    }),
  );
}

/** The classification of a refused query, or the message of anything else; neither names an academy. */
function logFailure(event: string, error: unknown, day?: string): void {
  console.error(
    JSON.stringify({
      event,
      day,
      ...(error instanceof AnalyticsEngineQueryError
        ? { failure: error.failure }
        : { error: (error instanceof Error ? error.message : String(error)).slice(0, 512) }),
    }),
  );
}

/** The log line is sampled away more often than not; the signal row is what the alert check counts. */
function reportLate(env: Env, subject: RollupLateSubject): void {
  console.error(JSON.stringify({ event: "analytics_rollup_late", subject }));
  writeRollupLateSignal(env, subject);
}

/**
 * Closes as many of `due`, in order, as the tick's bounds allow. A try is written
 * to D1, and counted in `tried`, before the day is read, so that a run killed by
 * the platform still leaves it. `broken` is a failure other than a refused query:
 * D1, the configuration, or a day too large to read.
 */
async function closeDays(
  env: Env,
  db: D1Database,
  due: readonly string[],
  tried: Map<string, number>,
): Promise<{ closed: string[]; broken: boolean }> {
  const spent: Spent = { statements: 0, rows: 0 };
  const closed: string[] = [];
  let closedRows = 0;
  let broken = false;
  for (const day of due.slice(0, ATTEMPTS_PER_TICK)) {
    if (closed.length === CLOSES_PER_TICK || closedRows >= TICK_ROWS) break;
    if (spent.statements >= TICK_STATEMENT_LIMIT) break;
    const rowsBefore = spent.rows;
    try {
      await recordAttempt(db, day, Date.now());
      tried.set(day, (tried.get(day) ?? 0) + 1);
      await closeDay(env, db, day, spent);
      closed.push(day);
      closedRows += spent.rows - rowsBefore;
    } catch (error) {
      logFailure("analytics_rollup_day_failed", error, day);
      if (!(error instanceof AnalyticsEngineQueryError)) {
        broken = true;
      } else if (error.failure === "permanent") {
        signalPermanentFailure(env);
      } else {
        // Temporary or hung. The account's query limit is shared by every environment, production included: stop.
        writeReadFailureSignal(env, "temporary");
        break;
      }
    }
  }
  return { closed, broken };
}

/**
 * What the open days that have been tried say, if anything: history about to be
 * lost comes before a late yesterday or a day that keeps failing. A day no run
 * has reached yet says nothing, as in the first backfill.
 */
function lateSubject(
  open: readonly string[],
  tried: ReadonlyMap<string, number>,
  now: number,
): RollupLateSubject | undefined {
  const failed = open.filter((day) => tried.has(day));
  if (failed.some((day) => dayStart(day) + RAW_DAYS * DAY_MS - now < EXPIRING_WITHIN_MS)) return "expiring";
  const today = dayOf(now);
  const late = failed.includes(addDays(today, -1)) && now - dayStart(today) >= LATE_AFTER_MS;
  return late || failed.some((day) => tried.get(day)! >= STUCK_ATTEMPTS) ? "yesterday" : undefined;
}

/** One cron run: say what is late, close what is due, then say what has become late. */
export async function runRollupTick(env: Env, now: number = Date.now()): Promise<void> {
  const db = env.ROLLUPS_DB;
  const days = candidateDays(now);
  let state: { closed: Set<string>; tried: Map<string, number> };
  try {
    if (db === undefined) throw new Error("The ROLLUPS_DB binding is not configured");
    state = await rollupState(db, days[0]!);
  } catch (error) {
    logFailure("analytics_rollup_unavailable", error);
    reportLate(env, "yesterday");
    throw error;
  }

  const { tried } = state;
  const yesterday = addDays(dayOf(now), -1);
  const open = days.filter((day) => !state.closed.has(day));
  // A day that has failed goes behind the others, the less often the sooner; then yesterday, then the oldest open
  // days: they expire first.
  const due = [...open].sort(
    (a, b) =>
      (tried.get(a) ?? 0) - (tried.get(b) ?? 0) ||
      Number(b === yesterday) - Number(a === yesterday) ||
      (a < b ? -1 : 1),
  );

  // Said before any day is read, from what earlier runs left: a run killed by its limits says nothing afterwards.
  const known = lateSubject(open, tried, now);
  if (known !== undefined) reportLate(env, known);

  const { closed, broken } = await closeDays(env, db, due, tried);

  let retentionFailed = false;
  if (closed.includes(yesterday)) {
    try {
      await removeExpired(db, monthsBefore(dayOf(now), KEEP_MONTHS), now - ERASED_MARK_DAYS * DAY_MS);
    } catch (error) {
      logFailure("analytics_rollup_retention_failed", error);
      retentionFailed = true;
    }
  }

  // One row a run.
  if (known !== undefined) return;
  const stillOpen = open.filter((day) => !closed.includes(day));
  const subject = lateSubject(stillOpen, tried, now) ?? (broken || retentionFailed ? "yesterday" : undefined);
  if (subject !== undefined) reportLate(env, subject);
}
