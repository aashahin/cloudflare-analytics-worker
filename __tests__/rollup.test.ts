// The daily rollup: which days a tick closes, what a closed day stores, and what happens when the source, D1 or an
// erasure gets in the way. The statements run for real on SQLite (fake-analytics-dataset.ts) and the writes run the
// real migration (fake-d1.ts).

import { afterEach, beforeEach, describe, expect, it, jest, setSystemTime } from "bun:test";

import type { Env } from "../src/env.ts";
import worker from "../src/index.ts";
import { createScopedToken } from "../src/lib/auth.ts";
import { encodeDayBreakdowns, parseDayBreakdowns, truncatePath } from "../src/lib/day-breakdowns.ts";
import { dayOf, dayStart, monthsBefore } from "../src/lib/day.ts";
import { trackEvents } from "../src/lib/ingest.ts";
import { clearAnalyticsQueryCache } from "../src/lib/query.ts";
import { hashCacheKey } from "../src/lib/query-cache.ts";
import { candidateDays, runRollupTick } from "../src/lib/rollup.ts";
import { fakeDataset, type RawEvent } from "./fake-analytics-dataset.ts";
import { fakeAnalyticsSql, refusing, sqlFailure, type AnalyticsRow } from "./fake-analytics-sql.ts";
import { fakeD1 } from "./fake-d1.ts";

/** 04:00 in Riyadh on 23 December: yesterday ended four hours ago. */
const NOW = Date.parse("2026-12-23T01:00:00.000Z");
const YESTERDAY = "2026-12-22";
/** Noon in Riyadh, yesterday. */
const IN_DAY = "2026-12-22T09:00:00Z";
const DAY_MS = 24 * 60 * 60 * 1000;

const originalConsole = { log: console.log, warn: console.warn, error: console.error };
let logged: string[];

beforeEach(() => {
  setSystemTime(new Date(NOW));
  logged = [];
  const capture = (line: unknown) => void logged.push(String(line));
  console.log = capture;
  console.warn = capture;
  console.error = capture;
  clearAnalyticsQueryCache();
});

afterEach(() => {
  setSystemTime();
  Object.assign(console, originalConsole);
  clearAnalyticsQueryCache();
});

function setup(environment = "production", dataset = "manhali_analytics") {
  const data = fakeDataset(dataset);
  const sql = fakeAnalyticsSql((statement) => data.answer(statement));
  const d1 = fakeD1();
  const points: AnalyticsEngineDataPoint[] = [];
  const env = {
    ENVIRONMENT: environment,
    ANALYTICS_SQL: sql.binding,
    ROLLUPS_DB: d1.binding,
    TENANT_ANALYTICS: { writeDataPoint: (point: AnalyticsEngineDataPoint) => void points.push(point) },
  } as unknown as Env;
  return { data, sql, d1, points, env };
}

type Fixture = ReturnType<typeof setup>;

/** Marks every candidate day closed but the named ones. */
function onlyOpen({ d1 }: Fixture, open: readonly string[], now = NOW): void {
  const insert = d1.db.query("INSERT INTO closed_days (day, closed_at) VALUES (?1, 0)");
  for (const day of candidateDays(now)) if (!open.includes(day)) insert.run(day);
}

/** The days the ticks under test closed. */
const closedDays = ({ d1 }: Fixture): string[] =>
  d1.rows<{ day: string }>("SELECT day FROM closed_days WHERE closed_at > 0 ORDER BY day").map((row) => row.day);

interface StoredRow {
  tenant_id: string;
  day: string;
  views: number;
  visitors: number;
  time_sum: number;
  time_count: number;
  refresh_until: number | null;
  breakdowns: string;
}

const stored = ({ d1 }: Fixture): StoredRow[] =>
  d1.rows<StoredRow>(
    "SELECT tenant_id, day, views, visitors, time_sum, time_count, refresh_until, breakdowns FROM day_rollups ORDER BY tenant_id, day",
  );

const rowOf = (fixture: Fixture, tenant: string): StoredRow => {
  const row = stored(fixture).find((candidate) => candidate.tenant_id === tenant);
  if (row === undefined) throw new Error(`no row for ${tenant}`);
  return row;
};

const signals = ({ points }: Fixture): string[] => points.map((point) => `${point.blobs![1]}:${point.blobs![2]}`);

const events = (tenant: string, count: number, event: (index: number) => Partial<RawEvent> = () => ({})): RawEvent[] =>
  Array.from({ length: count }, (_, index) => ({ tenant, at: IN_DAY, ...event(index) }));

/** Which day a statement reads: the Riyadh day its lower bound begins. */
const dayRead = (statement: string): string => dayOf(Date.parse(/timestamp >= '([^']+)'/.exec(statement)![1]!));

describe("the day", () => {
  it("is a Riyadh day: it begins at 21:00 UTC", () => {
    expect(dayOf(Date.parse("2026-12-21T20:59:59.999Z"))).toBe("2026-12-21");
    expect(dayOf(Date.parse("2026-12-21T21:00:00.000Z"))).toBe("2026-12-22");
    expect(dayStart("2026-12-22")).toBe(Date.parse("2026-12-21T21:00:00.000Z"));
    expect(monthsBefore("2026-12-23", 25)).toBe("2024-11-23");
    expect(monthsBefore("2026-03-31", 25)).toBe("2024-02-29");
  });

  it("rotates the visitor hash at Riyadh midnight, not at UTC midnight", async () => {
    const written: AnalyticsEngineDataPoint[] = [];
    const env = {
      FINGERPRINT_SECRET: "secret",
      ANALYTICS: { writeDataPoint: (point: AnalyticsEngineDataPoint) => void written.push(point) },
    } as unknown as Env;
    const request = new Request("https://analytics.example.com/api/collect", {
      headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) Firefox/140.0", "CF-Connecting-IP": "1.2.3.4" },
    });
    for (const at of ["2026-12-22T20:59:59Z", "2026-12-22T21:00:00Z", "2026-12-22T23:59:59Z", "2026-12-23T00:00:00Z"]) {
      setSystemTime(new Date(at));
      await trackEvents(request, env, [{ tenantId: "a", pagePath: "/" }]);
    }

    const [before, after, lateUtc, nextUtc] = written.map((point) => point.blobs![2]);
    expect(before).not.toBe(after);
    expect(lateUtc).toBe(after);
    expect(nextUtc).toBe(after);
  });

  it("can be closed from 30 minutes after its end, and no longer once 89 days old", () => {
    expect(candidateDays(Date.parse("2026-12-22T21:29:59Z")).at(-1)).toBe("2026-12-21");
    expect(candidateDays(Date.parse("2026-12-22T21:30:00Z")).at(-1)).toBe("2026-12-22");

    const days = candidateDays(NOW);
    expect(dayStart(days[0]!)).toBeGreaterThanOrEqual(NOW - 89 * DAY_MS);
    expect(dayStart(days[0]!) - DAY_MS).toBeLessThan(NOW - 89 * DAY_MS);
    expect(days.at(-1)).toBe(YESTERDAY);
    expect(new Set(days).size).toBe(days.length);
  });
});

describe("closing a day", () => {
  it("costs 6 statements and gives each academy its own figures", async () => {
    const fixture = setup();
    onlyOpen(fixture, [YESTERDAY]);
    fixture.data.add([
      { tenant: "academy_a", at: "2026-12-21T21:00:00Z", path: "/", visitor: "v1", source: "google" },
      { tenant: "academy_a", at: IN_DAY, path: "/courses", visitor: "v1", referrer: "google.com" },
      { tenant: "academy_a", at: IN_DAY, path: "/", visitor: "v2", device: "Mobile", country: "EG", city: "Cairo" },
      { tenant: "academy_a", at: IN_DAY, type: "beacon", seconds: 30, visitor: "v2" },
      // A visitor seen only by a beacon counts, as in the dashboard's overview.
      { tenant: "academy_a", at: "2026-12-22T20:59:59Z", type: "beacon", seconds: 12.5, visitor: "v3" },
      { tenant: "academy_a", at: IN_DAY, type: "event", name: "signup", visitor: "v1" },
      // The day before and the day after.
      { tenant: "academy_a", at: "2026-12-21T20:59:59Z", visitor: "v9" },
      { tenant: "academy_a", at: "2026-12-22T21:00:00Z", visitor: "v9" },
      { tenant: "academy_b", at: IN_DAY, path: "/", visitor: "v1" },
      { tenant: "only_events", at: IN_DAY, type: "event", name: "download", visitor: "v5" },
    ]);

    await runRollupTick(fixture.env);

    expect(fixture.sql.sql).toHaveLength(6);
    for (const statement of fixture.sql.sql) {
      expect(statement).toContain('FROM events.analyticsEngine."manhali_analytics"');
      expect(statement).toContain("timestamp >= '2026-12-21T21:00:00Z' AND timestamp < '2026-12-22T21:00:00Z'");
    }
    expect(stored(fixture).map((row) => row.tenant_id)).toEqual(["academy_a", "academy_b", "only_events"]);
    const a = rowOf(fixture, "academy_a");
    expect(a).toMatchObject({ day: YESTERDAY, views: 3, visitors: 3, time_sum: 42.5, time_count: 2 });
    expect(a.refresh_until).toBeNull();
    expect(parseDayBreakdowns(a.breakdowns)).toEqual({
      v: 1,
      pages: [["/", 2, 2], ["/courses", 1, 1]],
      referrers: [["", "google", "", "", 1], ["google.com", "", "", "", 1]],
      geo: [["SA", "Riyadh", 2, 1], ["EG", "Cairo", 1, 1]],
      devices: [["Desktop", 2, 1], ["Mobile", 1, 1]],
      events: [["signup", 1, 1]],
      other: { pages: 0, referrers: 0, geo: 0, events: 0 },
    });
    expect(rowOf(fixture, "academy_b")).toMatchObject({ views: 1, visitors: 1, time_sum: 0, time_count: 0 });
    const eventOnly = rowOf(fixture, "only_events");
    expect(eventOnly).toMatchObject({ views: 0, visitors: 0, time_sum: 0, time_count: 0 });
    expect(parseDayBreakdowns(eventOnly.breakdowns).events).toEqual([["download", 1, 1]]);
    expect(closedDays(fixture)).toEqual([YESTERDAY]);
    expect(signals(fixture)).toEqual([]);

    const line = JSON.parse(logged.find((entry) => entry.includes("analytics_rollup_day_closed"))!);
    expect(line).toMatchObject({ day: YESTERDAY, academies: 3, statements: 6 });
    expect(line.durationMs).toBeGreaterThanOrEqual(0);
    expect(logged.join("\n")).not.toMatch(/academy_|only_events/);
  });

  it("reads the sandbox dataset in the sandbox", async () => {
    const fixture = setup("staging", "manhali_analytics_sandbox");
    onlyOpen(fixture, [YESTERDAY]);
    fixture.data.add([{ tenant: "a", at: IN_DAY }]);

    await runRollupTick(fixture.env);

    for (const statement of fixture.sql.sql) expect(statement).toContain('"manhali_analytics_sandbox"');
    expect(stored(fixture)).toHaveLength(1);
  });

  it("records a day with no visits as closed, with no row", async () => {
    const fixture = setup();
    onlyOpen(fixture, [YESTERDAY]);

    await runRollupTick(fixture.env);

    expect(closedDays(fixture)).toEqual([YESTERDAY]);
    expect(stored(fixture)).toEqual([]);
    expect(fixture.d1.batches).toBeLessThanOrEqual(1);
  });

  it("skips a row under an unsafe academy id and logs it without the id", async () => {
    const fixture = setup();
    onlyOpen(fixture, [YESTERDAY]);
    fixture.data.add([
      { tenant: "bad id'\\", at: IN_DAY },
      { tenant: "good", at: IN_DAY },
    ]);

    await runRollupTick(fixture.env);

    expect(stored(fixture).map((row) => row.tenant_id)).toEqual(["good"]);
    expect(logged.some((line) => line.includes("analytics_rollup_rows_skipped"))).toBe(true);
    expect(logged.join("\n")).not.toContain("bad id");
  });

  it("ends in the same rows when a day is closed again", async () => {
    const fixture = setup();
    onlyOpen(fixture, [YESTERDAY]);
    fixture.data.add(events("a", 3, (index) => ({ path: `/${index}`, visitor: `v${index}` })));
    await runRollupTick(fixture.env);
    const first = stored(fixture);

    fixture.d1.db.run(`DELETE FROM closed_days WHERE day = '${YESTERDAY}'`);
    await runRollupTick(fixture.env);

    expect(stored(fixture)).toEqual(first);
    expect(closedDays(fixture)).toEqual([YESTERDAY]);
  });

  it("is not closed when interrupted between batches, and resumes to the same rows", async () => {
    const academies = Array.from({ length: 100 }, (_, index) => ({ tenant: `t${index}`, at: IN_DAY }));
    const clean = setup();
    onlyOpen(clean, [YESTERDAY]);
    clean.data.add(academies);
    await runRollupTick(clean.env);
    expect(clean.d1.batches).toBeGreaterThan(1);

    const fixture = setup();
    onlyOpen(fixture, [YESTERDAY]);
    fixture.data.add(academies);
    fixture.d1.fail = (statement, batch) => batch === 2 && statement.includes("day_rollups");
    await runRollupTick(fixture.env);

    expect(closedDays(fixture)).toEqual([]);
    expect(stored(fixture).length).toBeGreaterThan(0);
    expect(stored(fixture).length).toBeLessThan(100);
    expect(signals(fixture)).toEqual(["analytics-rollup-late:yesterday"]);

    fixture.d1.fail = undefined;
    await runRollupTick(fixture.env);

    expect(closedDays(fixture)).toEqual([YESTERDAY]);
    expect(stored(fixture)).toEqual(stored(clean));
  });

  it("ends in the same rows under two ticks at once", async () => {
    const fixture = setup();
    onlyOpen(fixture, [YESTERDAY]);
    fixture.data.add([...events("a", 2), ...events("b", 5)]);

    await Promise.all([runRollupTick(fixture.env), runRollupTick(fixture.env)]);

    expect(stored(fixture).map((row) => [row.tenant_id, row.views])).toEqual([["a", 2], ["b", 5]]);
    expect(closedDays(fixture)).toEqual([YESTERDAY]);
    expect(signals(fixture)).toEqual([]);
  });

  it("runs from the cron handler", async () => {
    const fixture = setup();
    onlyOpen(fixture, [YESTERDAY]);
    fixture.data.add([{ tenant: "a", at: IN_DAY }]);

    await worker.scheduled({} as ScheduledController, fixture.env);

    expect(closedDays(fixture)).toEqual([YESTERDAY]);
  });
});

describe("a tick", () => {
  it("closes 3 of 89 open days, yesterday first and then the oldest, until all are closed", async () => {
    const fixture = setup();
    const days = candidateDays(NOW);
    expect(days.length).toBeGreaterThanOrEqual(88);

    await runRollupTick(fixture.env);

    expect(fixture.sql.sql).toHaveLength(18);
    expect([0, 6, 12].map((index) => dayRead(fixture.sql.sql[index]!))).toEqual([YESTERDAY, days[0]!, days[1]!]);
    expect(closedDays(fixture)).toEqual([days[0]!, days[1]!, YESTERDAY]);
    expect(signals(fixture)).toEqual([]);

    for (let tick = 1; tick < Math.ceil(days.length / 3); tick += 1) await runRollupTick(fixture.env);
    expect(closedDays(fixture)).toEqual(days);
    expect(fixture.sql.sql).toHaveLength(days.length * 6);

    await runRollupTick(fixture.env);
    expect(fixture.sql.sql).toHaveLength(days.length * 6);
  });

  it("ends at a temporary refusal, leaving nothing of the day behind", async () => {
    const fixture = setup();
    onlyOpen(fixture, [candidateDays(NOW)[40]!, YESTERDAY]);
    fixture.sql.answer = refusing(true);

    await runRollupTick(fixture.env);

    expect(fixture.sql.sql).toHaveLength(1);
    expect(stored(fixture)).toEqual([]);
    expect(closedDays(fixture)).toEqual([]);
    expect(signals(fixture)).toEqual(["analytics-read-failed:temporary"]);
  });

  it("goes on to the other days after a permanent failure, without closing that one", async () => {
    const fixture = setup();
    fixture.data.add([{ tenant: "a", at: IN_DAY }]);
    fixture.sql.answer = (statement) => {
      // The last statement of yesterday fails: nothing of the other five may be kept.
      if (dayRead(statement) === YESTERDAY && statement.includes("blob12")) throw sqlFailure(false);
      return fixture.data.answer(statement);
    };

    await runRollupTick(fixture.env);

    const days = candidateDays(NOW);
    expect(stored(fixture)).toEqual([]);
    expect(closedDays(fixture)).toEqual(days.slice(0, 3));
    expect(signals(fixture)).toEqual(["analytics-read-failed:permanent"]);
  });

  it("stops after a bounded number of days when every one fails", async () => {
    const fixture = setup();
    fixture.sql.answer = refusing(false);

    await runRollupTick(fixture.env);

    expect(fixture.sql.sql).toHaveLength(6);
    expect(closedDays(fixture)).toEqual([]);
  });

  it("gives up on a statement that never answers, and ends", async () => {
    jest.useFakeTimers({ now: NOW });
    try {
      const fixture = setup();
      onlyOpen(fixture, [candidateDays(NOW)[40]!, YESTERDAY]);
      fixture.sql.answer = () => new Promise<never>(() => undefined);
      let done = false;
      const tick = runRollupTick(fixture.env).then(() => {
        done = true;
      });
      for (let waited = 0; waited < 20_000 && !done; waited += 500) {
        // A digest settles off the microtask queue: a real turn of the event loop.
        await hashCacheKey("turn");
        jest.advanceTimersByTime(500);
      }
      await tick;

      expect(fixture.sql.sql).toHaveLength(1);
      expect(closedDays(fixture)).toEqual([]);
      expect(signals(fixture)).toEqual(["analytics-read-failed:temporary"]);
    } finally {
      jest.useRealTimers();
    }
  });

  it("reports a missing SQL binding and closes nothing", async () => {
    const fixture = setup();
    onlyOpen(fixture, [YESTERDAY]);
    delete (fixture.env as { ANALYTICS_SQL?: unknown }).ANALYTICS_SQL;

    await runRollupTick(fixture.env);

    expect(closedDays(fixture)).toEqual([]);
    expect(signals(fixture)).toEqual(["analytics-read-failed:permanent"]);
  });

  it("does not take a row without its figures for an empty day", async () => {
    const fixture = setup();
    onlyOpen(fixture, [YESTERDAY]);
    fixture.sql.answer = (statement) => (statement.includes("time_count") ? [{ index1: "a" }] : []);

    await runRollupTick(fixture.env);

    expect(closedDays(fixture)).toEqual([]);
    expect(stored(fixture)).toEqual([]);
    expect(signals(fixture)).toEqual(["analytics-read-failed:permanent"]);
  });
});

/**
 * Answers from a description of a fleet's pages instead of raw rows, for days too large to hold: each academy has
 * `home` views of "/" and `paths` further distinct paths of `length` characters with one view each, and no other list.
 */
function pagesFleet(academies: readonly { id: string; paths: number; length?: number; home?: number }[]) {
  const sent = { rows: 0, characters: 0 };
  const sorted = [...academies].sort((a, b) => (a.id < b.id ? -1 : 1));
  const answer = (statement: string): AnalyticsRow[] => {
    const after = /index1 > '([^']*)'/.exec(statement)?.[1];
    const named = /index1 IN \(([^)]*)\)/.exec(statement)?.[1]?.split(", ");
    const ids = named && new Set(named.map((id) => id.slice(1, -1)));
    const wanted = sorted.filter(({ id }) => (after === undefined || id > after) && (ids === undefined || ids.has(id)));
    const limit = Number(/LIMIT (\d+)/.exec(statement)![1]);
    const rows: AnalyticsRow[] = [];
    if (statement.includes("time_count")) {
      for (const { id, paths, home = 0 } of wanted.slice(0, limit)) {
        rows.push({ index1: id, views: paths + home, visitors: 1, time_sum: 0, time_count: 0 });
      }
    } else if (statement.includes("COUNT(DISTINCT blob2)")) {
      for (const { id, paths, home = 0 } of wanted.slice(0, limit)) {
        rows.push({ index1: id, views: paths + home, keys0: paths + Math.min(home, 1) });
      }
    } else if (statement.includes("blob2")) {
      const cut = Number(/substring\(blob2, 1, (\d+)\)/.exec(statement)?.[1] ?? Number.POSITIVE_INFINITY);
      const homes = wanted.filter(({ home = 0 }) => home > 0).sort((a, b) => b.home! - a.home!);
      for (const { id, home } of homes.slice(0, limit)) rows.push({ index1: id, path: "/", views: home!, visitors: 1 });
      for (const { id, paths, length = 8 } of wanted) {
        for (let index = 0; index < paths && rows.length < limit; index += 1) {
          const path = `/${index}/`.padEnd(length, "x").slice(0, cut);
          rows.push({ index1: id, path, views: 1, visitors: 1 });
          sent.characters += path.length + id.length;
        }
      }
    }
    sent.rows += rows.length;
    return rows;
  };
  return { answer, sent };
}

describe("an answer that reaches the row limit", () => {
  it("is read again academy by academy", async () => {
    const fixture = setup();
    onlyOpen(fixture, [YESTERDAY]);
    for (const tenant of ["a", "b", "c"]) {
      fixture.data.add(events(tenant, 4_000, (index) => ({ path: `/${index}`, visitor: `v${index}` })));
    }

    await runRollupTick(fixture.env);

    // Totals 1; pages: the full answer, the academies' sizes and the three long ones alone; the four other lists 1 each.
    expect(fixture.sql.sql).toHaveLength(10);
    for (const tenant of ["a", "b", "c"]) {
      const row = rowOf(fixture, tenant);
      const lists = parseDayBreakdowns(row.breakdowns);
      expect(row.views).toBe(4_000);
      expect(lists.pages).toHaveLength(100);
      expect(lists.other.pages).toBe(3_900);
    }
    expect(closedDays(fixture)).toEqual([YESTERDAY]);
  });

  it("keeps an academy the totals do not name when its list is split", async () => {
    const fixture = setup();
    onlyOpen(fixture, [YESTERDAY]);
    for (const tenant of ["a", "b"]) {
      fixture.data.add([{ tenant, at: IN_DAY }]);
      fixture.data.add(events(tenant, 6_000, (index) => ({ type: "event", name: `e${index}` })));
    }
    fixture.data.add([
      { tenant: "0first", at: IN_DAY, type: "event", name: "x" },
      { tenant: "zlast", at: IN_DAY, type: "event", name: "x" },
    ]);

    await runRollupTick(fixture.env);

    expect(stored(fixture).map((row) => row.tenant_id)).toEqual(["0first", "a", "b", "zlast"]);
    expect(parseDayBreakdowns(rowOf(fixture, "zlast").breakdowns).events).toEqual([["x", 1, 1]]);
    expect(parseDayBreakdowns(rowOf(fixture, "a").breakdowns).other.events).toBe(5_950);
  });

  it.each(["events", "referrers"] as const)("counts the %s rows that never arrived in other", async (list) => {
    const fixture = setup();
    onlyOpen(fixture, [YESTERDAY]);
    fixture.data.add([{ tenant: "a", at: IN_DAY }]);
    fixture.data.add(
      events("a", 10_050, (index) => (list === "events" ? { type: "event", name: `e${index}` } : { campaign: `c${index}` })),
    );

    await runRollupTick(fixture.env);

    const day = parseDayBreakdowns(rowOf(fixture, "a").breakdowns);
    expect(day[list]).toHaveLength(50);
    expect(day.other[list]).toBe(10_000);
    expect(day.partial).toEqual([list]);
  });

  it("keeps the top rows of one academy at the limit and counts the rest as other", async () => {
    const fixture = setup();
    onlyOpen(fixture, [YESTERDAY]);
    fixture.data.add(events("a", 10_050, (index) => ({ path: `/${index}` })));
    fixture.data.add(events("a", 3, () => ({ path: "/popular" })));

    await runRollupTick(fixture.env);

    // The full answer, and the one long academy's top rows.
    expect(fixture.sql.sql.filter((statement) => statement.includes("GROUP BY index1, path"))).toHaveLength(2);
    const lists = parseDayBreakdowns(rowOf(fixture, "a").breakdowns);
    expect(lists.pages[0]).toEqual(["/popular", 3, 1]);
    expect(lists.pages).toHaveLength(100);
    expect(lists.other.pages).toBe(10_053 - 3 - 99);
    expect(lists.partial).toEqual(["pages"]);
    expect(closedDays(fixture)).toEqual([YESTERDAY]);
  });

  it("pages the totals by academy id beyond the limit", async () => {
    const fixture = setup();
    onlyOpen(fixture, [YESTERDAY]);
    fixture.data.add(Array.from({ length: 10_500 }, (_, index) => ({ tenant: `t${index}`, at: IN_DAY })));

    await runRollupTick(fixture.env);

    const rows = stored(fixture);
    expect(rows).toHaveLength(10_500);
    expect(rows.every((row) => row.views === 1 && row.visitors === 1)).toBe(true);
    expect(fixture.sql.sql.filter((statement) => statement.includes("index1 > 't"))).not.toEqual([]);
    expect(closedDays(fixture)).toEqual([YESTERDAY]);
  }, 30_000);

  it("reads alone an academy whose few values combine into many rows", async () => {
    const fixture = setup();
    onlyOpen(fixture, [YESTERDAY]);
    // 150 sources with 100 campaigns each: 15,000 rows.
    fixture.data.add(
      events("a", 15_000, (index) => ({ source: `s${index % 150}`, campaign: `c${Math.floor(index / 150)}` })),
    );

    await runRollupTick(fixture.env);

    const day = parseDayBreakdowns(rowOf(fixture, "a").breakdowns);
    expect(day.referrers.length + day.other.referrers).toBe(15_000);
    // The full answer, and the academy alone.
    expect(fixture.sql.sql.filter((statement) => statement.includes("GROUP BY index1, blob7"))).toHaveLength(2);
  }, 30_000);

  it("halves a group of academies when rows arrive between the count and the read", async () => {
    const fixture = setup();
    onlyOpen(fixture, [YESTERDAY]);
    const tenants = ["a", "b", "c", "d", "e", "f"];
    const paths = (tenant: string, from: number, count: number) =>
      events(tenant, count, (index) => ({ path: `/${from + index}` }));
    // 10,800 rows: counted as two groups, the first of which then grows past the limit.
    fixture.data.add(tenants.flatMap((tenant) => paths(tenant, 0, 1_800)));
    let grown = false;
    fixture.sql.answer = (statement) => {
      const answer = fixture.data.answer(statement);
      if (statement.includes("keys0") && !grown) {
        grown = true;
        fixture.data.add(tenants.slice(0, 5).flatMap((tenant) => paths(tenant, 1_800, 300)));
      }
      return answer;
    };

    await runRollupTick(fixture.env);

    // A row lost anywhere would be missing from `other`.
    const pages = tenants.map((tenant) => parseDayBreakdowns(rowOf(fixture, tenant).breakdowns));
    expect(pages.map((day) => day.pages.length + day.other.pages)).toEqual([2_100, 2_100, 2_100, 2_100, 2_100, 1_800]);
    expect(closedDays(fixture)).toEqual([YESTERDAY]);
  }, 30_000);

  it("starts no further day in a tick that has already read many rows", async () => {
    const fixture = setup();
    const older = candidateDays(NOW)[40]!;
    onlyOpen(fixture, [older, YESTERDAY]);
    fixture.data.add(events("a", 9_000, (index) => ({ path: `/${index}`, visitor: `v${index}` })));
    fixture.data.add(Array.from({ length: 9_000 }, (_, index) => ({ tenant: "b", at: IN_DAY, type: "event" as const, name: `e${index}` })));
    fixture.data.add(Array.from({ length: 16_000 }, (_, index) => ({ tenant: `c${index % 8_000}`, at: IN_DAY })));

    await runRollupTick(fixture.env);
    expect(closedDays(fixture)).toEqual([YESTERDAY]);

    await runRollupTick(fixture.env);
    expect(closedDays(fixture)).toEqual([older, YESTERDAY]);
  }, 30_000);
});

describe("a day some academies are flooding", () => {
  const academy = (index: number) => `a${String(index).padStart(5, "0")}`;

  /** A quiet academy's day, and the row it must be stored as. */
  const quiet = (tenant: string): RawEvent[] => [
    { tenant, at: IN_DAY, path: "/", visitor: "v1", source: "google" },
    { tenant, at: IN_DAY, path: "/", visitor: "v2" },
    { tenant, at: IN_DAY, path: "/courses", visitor: "v1" },
    { tenant, at: IN_DAY, type: "event", name: "signup", visitor: "v1" },
  ];
  const QUIET = {
    v: 1,
    pages: [["/", 2, 2], ["/courses", 1, 1]],
    referrers: [["", "google", "", "", 1]],
    geo: [["SA", "Riyadh", 3, 2]],
    devices: [["Desktop", 3, 2]],
    events: [["signup", 1, 1]],
    other: { pages: 0, referrers: 0, geo: 0, events: 0 },
  };

  /** Each quiet academy is stored with exactly its own figures. */
  function expectQuiet(fixture: Fixture, tenants: readonly string[]): void {
    const rows = new Map(stored(fixture).map((row) => [row.tenant_id, row]));
    const inexact = tenants.filter((tenant) => {
      const row = rows.get(tenant);
      return row === undefined || row.views !== 3 || row.visitors !== 2 || row.breakdowns !== JSON.stringify(QUIET);
    });
    expect(inexact).toEqual([]);
  }

  const lists = (fixture: Fixture, tenant: string) => parseDayBreakdowns(rowOf(fixture, tenant).breakdowns);
  const held = (entries: readonly (readonly (string | number)[])[], at: number) =>
    entries.reduce((total, entry) => total + (entry[at] as number), 0);

  it("closes with one academy of 50,000 distinct paths beside 200 quiet ones", async () => {
    const fixture = setup();
    onlyOpen(fixture, [YESTERDAY]);
    const tenants = Array.from({ length: 200 }, (_, index) => academy(index));
    fixture.data.add(tenants.flatMap(quiet));
    fixture.data.add(events("flooded", 50_000, (index) => ({ path: `/${index}` })));
    fixture.data.add(events("flooded", 3, () => ({ path: "/popular" })));

    await runRollupTick(fixture.env);

    expect(closedDays(fixture)).toEqual([YESTERDAY]);
    expectQuiet(fixture, tenants);
    const { pages, other } = lists(fixture, "flooded");
    expect(pages[0]).toEqual(["/popular", 3, 1]);
    expect(pages).toHaveLength(100);
    expect(held(pages, 1) + other.pages).toBe(50_003);
    // The flood costs a look at the list, the sizes of its academies and one read of the flooded one's top rows.
    expect(fixture.sql.sql.length).toBeLessThanOrEqual(10);
  }, 60_000);

  it("closes with five flooded academies among 2,000, every list of theirs counted whole", async () => {
    const fixture = setup();
    onlyOpen(fixture, [YESTERDAY]);
    const flooded = [1, 400, 800, 1200, 1999].map(academy);
    const tenants = Array.from({ length: 2_000 }, (_, index) => academy(index)).filter((id) => !flooded.includes(id));
    fixture.data.add(tenants.flatMap(quiet));
    for (const tenant of flooded) {
      fixture.data.add(events(tenant, 10_050, (index) => ({ path: `/${index}`, campaign: `c${index}` })));
      fixture.data.add(events(tenant, 10_050, (index) => ({ type: "event", name: `e${index}` })));
    }

    await runRollupTick(fixture.env);

    expect(closedDays(fixture)).toEqual([YESTERDAY]);
    expectQuiet(fixture, tenants);
    for (const tenant of flooded) {
      const { pages, referrers, events: names, other } = lists(fixture, tenant);
      expect([held(pages, 1) + other.pages, held(referrers, 4) + other.referrers, held(names, 1) + other.events]).toEqual(
        [10_050, 10_050, 10_050],
      );
      expect([pages.length, referrers.length, names.length]).toEqual([100, 50, 50]);
    }
  }, 120_000);

  it("closes a day of 2,000 academies with 100 pages and 50 places each, past the row bound", async () => {
    const fixture = setup();
    onlyOpen(fixture, [YESTERDAY]);
    fixture.data.add(
      Array.from({ length: 200_000 }, (_, index) => ({
        tenant: academy(index % 2_000),
        at: IN_DAY,
        path: `/${Math.floor(index / 2_000)}`,
        city: `c${Math.floor(index / 2_000) % 50}`,
      })),
    );

    await runRollupTick(fixture.env);

    expect(closedDays(fixture)).toEqual([YESTERDAY]);
    const rows = stored(fixture);
    expect(rows).toHaveLength(2_000);
    const days = rows.map((row) => ({ views: row.views, ...parseDayBreakdowns(row.breakdowns) }));
    expect(days.every((day) => day.views === 100)).toBe(true);
    expect(days.every((day) => held(day.pages, 1) + day.other.pages === 100)).toBe(true);
    expect(days.every((day) => held(day.geo, 2) + day.other.geo === 100)).toBe(true);
    // Some 350,000 rows against 300,000: most academies are listed whole, and each list left short says so.
    expect(days.filter((day) => day.pages.length === 100 && day.geo.length === 50).length).toBeGreaterThan(1_400);
    expect(days.every((day) => day.pages.length === 100 || day.partial?.includes("pages"))).toBe(true);
    expect(days.every((day) => day.geo.length === 50 || day.partial?.includes("geo"))).toBe(true);
  }, 120_000);

});

describe("the stored breakdowns", () => {
  const size = (text: string) => new TextEncoder().encode(text).length;
  const sum = (entries: readonly (readonly (string | number)[])[], at: number) =>
    entries.reduce((total, entry) => total + (entry[at] as number), 0);
  const arabic = "%D8%A7%D9%84%D8%B1%D9%8A%D8%A7%D8%B6%D9%8A%D8%A7%D8%AA";

  it("keep the largest rows of each list and count the rest", () => {
    const pages = Array.from({ length: 150 }, (_, index): [string, number, number] => [`/${index}`, 150 - index, 1]);
    const events = Array.from({ length: 60 }, (_, index): [string, number, number] => [`e${index}`, 1, 1]);
    const document = parseDayBreakdowns(
      encodeDayBreakdowns({ pages: pages.toReversed(), referrers: [], geo: [], devices: [], events }),
    );

    expect(document.pages).toEqual(pages.slice(0, 100));
    expect(document.other.pages).toBe(sum(pages.slice(100), 1));
    // Equal counts are ordered by key.
    expect(document.events.map((entry) => entry[0])).toEqual(events.map((entry) => entry[0]).sort().slice(0, 50));
    expect(document.other.events).toBe(10);
  });

  it("stay within 32 KiB of UTF-8, dropping the smallest rows into other", () => {
    const lists = {
      pages: Array.from({ length: 100 }, (_, index): [string, number, number] => [
        `/courses/${index}/${arabic.repeat(12)}`,
        1_000 - index,
        3,
      ]),
      referrers: Array.from({ length: 50 }, (_, index): [string, string, string, string, number] => [
        `r${index}.example`,
        "مصدر".repeat(50),
        "وسيط".repeat(50),
        "حملة".repeat(50),
        500 - index,
      ]),
      geo: Array.from({ length: 50 }, (_, index): [string, string, number, number] => ["SA", `مدينة ${index}`, 2, 1]),
      devices: [["Desktop", 5, 2], ["Mobile", 4, 2], ["Tablet", 1, 1]] as [string, number, number][],
      events: Array.from({ length: 50 }, (_, index): [string, number, number] => [`event ${index}`, 1, 1]),
    };

    const text = encodeDayBreakdowns(lists);
    const document = parseDayBreakdowns(text);

    expect(size(text)).toBeLessThanOrEqual(32 * 1024);
    expect(size(text)).toBeGreaterThan(30 * 1024);
    expect(document.devices).toHaveLength(3);
    expect(sum(document.pages, 1) + document.other.pages).toBe(sum(lists.pages, 1));
    expect(sum(document.referrers, 4) + document.other.referrers).toBe(sum(lists.referrers, 4));
    expect(sum(document.geo, 2) + document.other.geo).toBe(sum(lists.geo, 2));
    expect(sum(document.events, 1) + document.other.events).toBe(sum(lists.events, 1));
    // The smallest go first: a list keeps a row only while every dropped one is no larger.
    expect(document.events.length).toBeLessThan(50);
    expect(document.pages[0]![1]).toBe(1_000);
  });

  it("cut a path at 512 characters, never inside an escape, a letter or a surrogate pair", () => {
    const x = (length: number) => "x".repeat(length);
    expect(truncatePath("/short")).toBe("/short");
    expect(truncatePath(`${x(511)}%20tail`)).toBe(x(511));
    expect(truncatePath(`${x(510)}%20tail`)).toBe(x(510));
    expect(truncatePath(`${x(509)}%20tail`)).toBe(`${x(509)}%20`);
    expect(truncatePath(`${x(509)}%D8%A7`)).toBe(x(509));
    expect(truncatePath(`${x(506)}%D8%A7zz`)).toBe(`${x(506)}%D8%A7`);
    expect(truncatePath(`${x(506)}%E2%80%8Fzz`)).toBe(x(506));
    expect(truncatePath(`${x(511)}😀`)).toBe(x(511));
    expect(truncatePath(`${x(510)}😀zz`)).toBe(`${x(510)}😀`);
    for (let pad = 490; pad <= 512; pad += 1) {
      const cut = truncatePath(`${x(pad)}${arabic}`);
      expect(cut.length).toBeLessThanOrEqual(512);
      expect(() => decodeURIComponent(cut)).not.toThrow();
    }
  });

  it("add up the paths that become one when cut", () => {
    const long = "/x".repeat(300);
    const document = parseDayBreakdowns(
      encodeDayBreakdowns({
        pages: [[`${long}/1`, 4, 2], [`${long}/2`, 3, 1], ["/", 5, 5]],
        referrers: [],
        geo: [],
        devices: [],
        events: [],
      }),
    );
    expect(document.pages).toEqual([[long.slice(0, 512), 7, 3], ["/", 5, 5]]);
  });

  it("are read back strictly", () => {
    const valid = JSON.parse(encodeDayBreakdowns({ pages: [["/", 1, 1]], referrers: [], geo: [], devices: [], events: [] }));
    const changed = (change: Record<string, unknown>) => () => parseDayBreakdowns(JSON.stringify({ ...valid, ...change }));
    expect(changed({})).not.toThrow();
    for (const change of [
      { v: 2 },
      { extra: 1 },
      { pages: {} },
      { pages: [["/", 1]] },
      { pages: [["/", 1, 1, 1]] },
      { pages: [[1, 1, 1]] },
      { pages: [["/", -1, 1]] },
      { pages: [["/", 1.5, 1]] },
      { pages: [["/", "1", 1]] },
      { events: undefined },
      { other: { pages: 0, referrers: 0, geo: 0 } },
      { other: { pages: 0, referrers: 0, geo: 0, events: null } },
      { partial: [] },
      { partial: ["views"] },
      { partial: ["pages", "pages"] },
      { partial: "pages" },
    ]) {
      expect(changed(change), JSON.stringify(change)).toThrow();
    }
    expect(() => parseDayBreakdowns("")).toThrow();
    expect(() => parseDayBreakdowns("null")).toThrow();
  });
});

describe("an erased academy", () => {
  const erase = ({ d1 }: Fixture, tenant: string) =>
    d1.db.query("INSERT INTO erased_tenants (tenant_id, erased_at) VALUES (?1, ?2)").run(tenant, NOW);

  it("is never written back", async () => {
    const fixture = setup();
    onlyOpen(fixture, [YESTERDAY]);
    fixture.data.add([...events("gone", 2), ...events("kept", 1)]);
    erase(fixture, "gone");

    await runRollupTick(fixture.env);

    expect(stored(fixture).map((row) => row.tenant_id)).toEqual(["kept"]);
    expect(closedDays(fixture)).toEqual([YESTERDAY]);
  });

  it("stays erased when the erasure lands between the reads and the write", async () => {
    const fixture = setup();
    onlyOpen(fixture, [YESTERDAY]);
    fixture.data.add([...events("gone", 2), ...events("kept", 1)]);
    fixture.sql.answer = (statement) => {
      if (statement.includes("blob12")) erase(fixture, "gone");
      return fixture.data.answer(statement);
    };

    await runRollupTick(fixture.env);

    expect(stored(fixture).map((row) => row.tenant_id)).toEqual(["kept"]);
  });
});

describe("erasing an academy's history", () => {
  const ADMIN = "admin-secret";
  const PREVIOUS = "previous-admin-secret";

  function send(
    fixture: Fixture,
    { query = "?tenant_id=gone", token = ADMIN, method = "DELETE" } = {},
    env: Partial<Env> = {},
  ): Promise<Response> {
    return worker.fetch(
      new Request(`https://analytics.example.com/api/admin/rollups${query}`, {
        method,
        headers: { Authorization: `Bearer ${token}` },
      }),
      { ...fixture.env, AUTH_TOKEN: ADMIN, AUTH_TOKEN_PREVIOUS: PREVIOUS, ...env },
    );
  }

  /** Two days of `gone` and one of `kept`. */
  function history(): Fixture {
    const fixture = setup();
    const day = fixture.d1.db.query(
      "INSERT INTO day_rollups (tenant_id, day, views, visitors, time_sum, time_count, computed_at, breakdowns) VALUES (?1, ?2, 1, 1, 0, 0, 0, '{}')",
    );
    day.run("gone", "2026-12-20");
    day.run("gone", "2026-12-21");
    day.run("kept", "2026-12-21");
    return fixture;
  }

  const tenantsStored = (fixture: Fixture): string[] => stored(fixture).map((row) => row.tenant_id);
  const marks = ({ d1 }: Fixture) =>
    d1.rows<{ tenant_id: string; erased_at: number }>("SELECT tenant_id, erased_at FROM erased_tenants");

  it("deletes the academy's days, marks it and says how many went, however often it is asked", async () => {
    const fixture = history();

    const first = await send(fixture);

    expect(first.status).toBe(200);
    expect(first.headers.get("Cache-Control")).toBe("no-store");
    expect(await first.json()).toEqual({ tenantId: "gone", deletedRows: 2 });
    expect(tenantsStored(fixture)).toEqual(["kept"]);
    expect(marks(fixture)).toEqual([{ tenant_id: "gone", erased_at: NOW }]);

    setSystemTime(new Date(NOW + DAY_MS));
    const again = await send(fixture);

    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ tenantId: "gone", deletedRows: 0 });
    // The mark is kept for its full time from the last request.
    expect(marks(fixture)).toEqual([{ tenant_id: "gone", erased_at: NOW + DAY_MS }]);
  });

  it("marks an academy that has no history yet, so the backfill never writes it", async () => {
    const fixture = setup();
    onlyOpen(fixture, [YESTERDAY]);
    fixture.data.add([...events("gone", 2), ...events("kept", 1)]);

    expect((await send(fixture)).status).toBe(200);
    await runRollupTick(fixture.env);

    expect(tenantsStored(fixture)).toEqual(["kept"]);
  });

  it("takes the current admin token only", async () => {
    const fixture = history();
    const scoped = await createScopedToken(ADMIN, "gone", 3600);

    expect((await send(fixture, { token: scoped })).status).toBe(403);
    expect((await send(fixture, { token: PREVIOUS })).status).toBe(403);
    expect(tenantsStored(fixture)).toEqual(["gone", "gone", "kept"]);
    expect(marks(fixture)).toEqual([]);
  });

  it("answers 400 to a missing or invalid id and 405 to another method", async () => {
    const fixture = history();

    for (const query of ["", "?tenant_id=", "?tenant_id=a%27%20OR%201", `?tenant_id=${"a".repeat(65)}`]) {
      expect((await send(fixture, { query })).status).toBe(400);
    }
    for (const method of ["GET", "POST", "PUT"]) {
      const response = await send(fixture, { method });
      expect(response.status).toBe(405);
      expect(response.headers.get("Allow")).toBe("DELETE");
    }
    expect(tenantsStored(fixture)).toEqual(["gone", "gone", "kept"]);
    expect(marks(fixture)).toEqual([]);
  });

  it("is never a success without the database", async () => {
    const response = await send(history(), {}, { ROLLUPS_DB: undefined });

    expect(response.status).toBe(500);
  });

  it("is never a success when D1 fails, and the mark and the delete stand or fall together", async () => {
    const fixture = history();
    fixture.d1.fail = (sql) => sql.startsWith("DELETE FROM day_rollups");

    const response = await send(fixture);

    expect(response.status).toBe(500);
    expect(tenantsStored(fixture)).toEqual(["gone", "gone", "kept"]);
    expect(marks(fixture)).toEqual([]);
    expect(logged.some((line) => line.includes("/api/admin/rollups"))).toBe(true);
  });
});

describe("retention", () => {
  function history(fixture: Fixture): void {
    const day = fixture.d1.db.query(
      "INSERT INTO day_rollups (tenant_id, day, views, visitors, time_sum, time_count, computed_at, breakdowns) VALUES ('a', ?1, 0, 0, 0, 0, 0, '{}')",
    );
    const closed = fixture.d1.db.query("INSERT INTO closed_days (day, closed_at) VALUES (?1, 0)");
    for (const old of ["2024-11-22", "2024-11-23"]) {
      day.run(old);
      closed.run(old);
    }
    const mark = fixture.d1.db.query("INSERT INTO erased_tenants (tenant_id, erased_at) VALUES (?1, ?2)");
    mark.run("old", NOW - 121 * DAY_MS);
    mark.run("recent", NOW - 119 * DAY_MS);
  }

  const kept = ({ d1 }: Fixture) => ({
    days: d1.rows<{ day: string }>("SELECT day FROM day_rollups WHERE day < '2025' ORDER BY day").map((row) => row.day),
    closed: d1.rows<{ day: string }>("SELECT day FROM closed_days WHERE day < '2025' ORDER BY day").map((row) => row.day),
    marks: d1.rows<{ tenant_id: string }>("SELECT tenant_id FROM erased_tenants ORDER BY tenant_id").map((row) => row.tenant_id),
  });

  it("drops days past 25 months and marks past 120 days once yesterday is closed", async () => {
    const fixture = setup();
    onlyOpen(fixture, [YESTERDAY]);
    history(fixture);

    await runRollupTick(fixture.env);

    expect(kept(fixture)).toEqual({ days: ["2024-11-23"], closed: ["2024-11-23"], marks: ["recent"] });
  });

  it("waits while yesterday is still open", async () => {
    const fixture = setup();
    onlyOpen(fixture, [YESTERDAY]);
    history(fixture);
    fixture.sql.answer = refusing(true);

    await runRollupTick(fixture.env);

    expect(kept(fixture).days).toEqual(["2024-11-22", "2024-11-23"]);
    expect(kept(fixture).marks).toEqual(["old", "recent"]);
  });
});

describe("the late signal", () => {
  const late = (subject: "yesterday" | "expiring") => ({
    indexes: ["ops"],
    blobs: ["signal", "analytics-rollup-late", subject],
    doubles: [1],
  });
  const lateRows = ({ points }: Fixture) => points.filter((point) => point.blobs![1] === "analytics-rollup-late");

  it("says yesterday once it is still open six hours after its end", async () => {
    const fixture = setup();
    onlyOpen(fixture, [YESTERDAY]);
    fixture.sql.answer = refusing(true);

    await runRollupTick(fixture.env, Date.parse("2026-12-23T02:59:59Z"));
    expect(lateRows(fixture)).toEqual([]);

    await runRollupTick(fixture.env, Date.parse("2026-12-23T03:00:00Z"));
    expect(lateRows(fixture)).toEqual([late("yesterday")]);
  });

  it("says expiring, in one row, when a day that failed has less than two days of raw rows left", async () => {
    const fixture = setup();
    const at = Date.parse("2026-12-23T12:00:00Z");
    onlyOpen(fixture, [candidateDays(at)[0]!, YESTERDAY], at);
    fixture.sql.answer = refusing(false);

    await runRollupTick(fixture.env, at);

    expect(lateRows(fixture)).toEqual([late("expiring")]);
  });

  it("says expiring when D1 refuses to record any try, so no day is ever read", async () => {
    const fixture = setup();
    const at = Date.parse("2026-12-23T12:00:00Z");
    onlyOpen(fixture, [candidateDays(at)[0]!, YESTERDAY], at);
    fixture.d1.fail = (statement) => statement.startsWith("INSERT INTO close_attempts");

    await runRollupTick(fixture.env, at);

    expect(fixture.sql.sql).toEqual([]);
    expect(lateRows(fixture)).toEqual([late("expiring")]);
  });

  it("still says expiring in a run that began by saying yesterday", async () => {
    const fixture = setup();
    const at = Date.parse("2026-12-23T12:00:00Z");
    const [oldest, stuck] = [candidateDays(at)[0]!, candidateDays(at)[40]!];
    onlyOpen(fixture, [oldest, stuck], at);
    fixture.d1.db.query("INSERT INTO close_attempts (day, attempts, attempted_at) VALUES (?1, 6, 0)").run(stuck);
    fixture.d1.fail = (statement) => statement.startsWith("INSERT INTO close_attempts");

    await runRollupTick(fixture.env, at);

    expect(lateRows(fixture)).toEqual([late("yesterday"), late("expiring")]);
  });

  it("is silent when the tick closes what was due", async () => {
    const fixture = setup();

    await runRollupTick(fixture.env, Date.parse("2026-12-23T12:00:00Z"));

    // 86 days are still to be backfilled, none of them near the end of its raw rows.
    expect(fixture.points).toEqual([]);
  });

  it("is loud without the database", async () => {
    const fixture = setup();
    delete (fixture.env as { ROLLUPS_DB?: unknown }).ROLLUPS_DB;

    await expect(runRollupTick(fixture.env)).rejects.toThrow("ROLLUPS_DB");

    expect(lateRows(fixture)).toEqual([late("yesterday")]);
    expect(logged.some((line) => line.includes("analytics_rollup_late"))).toBe(true);
    expect(fixture.sql.sql).toEqual([]);
  });

  it("is loud when D1 fails", async () => {
    const fixture = setup();
    fixture.d1.fail = (statement) => statement.includes("closed_days");

    await expect(runRollupTick(fixture.env)).rejects.toThrow("D1_ERROR");

    expect(lateRows(fixture)).toEqual([late("yesterday")]);
    expect(fixture.sql.sql).toEqual([]);
  });

  it("is loud when retention fails", async () => {
    const fixture = setup();
    onlyOpen(fixture, [YESTERDAY]);
    fixture.d1.fail = (statement) => statement.startsWith("DELETE");

    await runRollupTick(fixture.env);

    expect(closedDays(fixture)).toEqual([YESTERDAY]);
    expect(lateRows(fixture)).toEqual([late("yesterday")]);
  });
});

describe("a day that cannot be closed", () => {
  const lateRows = ({ points }: Fixture) =>
    points.filter((point) => point.blobs![1] === "analytics-rollup-late").map((point) => point.blobs![2]);
  const attempts = ({ d1 }: Fixture) =>
    d1.rows<{ day: string; attempts: number }>("SELECT day, attempts FROM close_attempts ORDER BY day");
  /** Noon UTC: yesterday ended fifteen hours ago. */
  const NOON = Date.parse("2026-12-23T12:00:00Z");

  /** Runs one tick on fake time, stepping it until the hang guard of a silent statement has ended it. */
  async function runHanging(fixture: Fixture, now: number): Promise<void> {
    let done = false;
    const tick = runRollupTick(fixture.env, now).then(() => {
      done = true;
    });
    for (let waited = 0; waited < 20_000 && !done; waited += 500) {
      await hashCacheKey("turn");
      jest.advanceTimersByTime(500);
    }
    await tick;
  }

  it("is marked in D1 before it is read", async () => {
    const fixture = setup();
    onlyOpen(fixture, [YESTERDAY]);
    const marked: unknown[] = [];
    fixture.sql.answer = (statement) => {
      if (marked.length === 0) marked.push(attempts(fixture));
      return fixture.data.answer(statement);
    };

    await runRollupTick(fixture.env);

    expect(marked).toEqual([[{ day: YESTERDAY, attempts: 1 }]]);
  });

  it("does not take the other days' turn after reading many rows", async () => {
    const fixture = setup();
    const older = candidateDays(NOON)[40]!;
    onlyOpen(fixture, [older, YESTERDAY], NOON);
    fixture.data.add(events("a", 9_000, (index) => ({ path: `/${index}` })));
    fixture.data.add(Array.from({ length: 36_000 }, (_, index) => ({ tenant: `c${index % 9_000}`, at: IN_DAY })));
    fixture.sql.answer = (statement) => {
      if (dayRead(statement) === YESTERDAY && statement.includes("blob12")) throw sqlFailure(false);
      return fixture.data.answer(statement);
    };

    await runRollupTick(fixture.env, NOON);

    expect(closedDays(fixture)).toEqual([older]);
  }, 30_000);

  it("goes behind the other open days when its statement hangs", async () => {
    jest.useFakeTimers({ now: NOON });
    try {
      const fixture = setup();
      const days = candidateDays(NOON);
      fixture.sql.answer = (statement) =>
        dayRead(statement) === YESTERDAY ? new Promise<never>(() => undefined) : fixture.data.answer(statement);

      await runHanging(fixture, NOON);
      expect(closedDays(fixture)).toEqual([]);

      await runHanging(fixture, NOON);
      expect(closedDays(fixture)).toEqual(days.slice(0, 3));
    } finally {
      jest.useRealTimers();
    }
  });

  it("does not keep the rest waiting when six days always fail", async () => {
    const fixture = setup();
    const days = candidateDays(NOON);
    const bad = new Set(days.slice(0, 6));
    fixture.sql.answer = (statement) => {
      if (bad.has(dayRead(statement))) throw sqlFailure(false);
      return fixture.data.answer(statement);
    };

    for (let tick = 0; tick < 3; tick += 1) await runRollupTick(fixture.env, NOON);

    expect(closedDays(fixture)).toContain(days[6]!);
    expect(closedDays(fixture).length).toBeGreaterThanOrEqual(4);
  });

  it("leaves its mark when the run never returns, and the next run passes it by and reports it", async () => {
    jest.useFakeTimers({ now: NOON });
    try {
      const fixture = setup();
      const older = candidateDays(NOON)[40]!;
      onlyOpen(fixture, [older, YESTERDAY], NOON);
      fixture.sql.answer = (statement) =>
        dayRead(statement) === YESTERDAY ? new Promise<never>(() => undefined) : fixture.data.answer(statement);

      // Killed by the platform: nothing after the read of yesterday ever runs.
      void runRollupTick(fixture.env, NOON);
      for (let turn = 0; turn < 10; turn += 1) await hashCacheKey(`turn ${turn}`);
      expect(attempts(fixture)).toEqual([{ day: YESTERDAY, attempts: 1 }]);
      expect(lateRows(fixture)).toEqual([]);

      // The next run says so before it reads anything, then closes the other day first.
      void runRollupTick(fixture.env, NOON);
      for (let turn = 0; turn < 10; turn += 1) await hashCacheKey(`turn ${turn}`);
      expect(lateRows(fixture)).toEqual(["yesterday"]);
      expect(closedDays(fixture)).toEqual([older]);
    } finally {
      jest.useRealTimers();
    }
  });

  it("is reported once six runs have tried it, however old it is", async () => {
    const fixture = setup();
    const old = candidateDays(NOW)[40]!;
    onlyOpen(fixture, [old]);
    fixture.sql.answer = refusing(true);

    for (let tick = 0; tick < 5; tick += 1) await runRollupTick(fixture.env);
    expect(lateRows(fixture)).toEqual([]);

    await runRollupTick(fixture.env);
    expect(lateRows(fixture)).toEqual(["yesterday"]);
    await runRollupTick(fixture.env);
    expect(lateRows(fixture)).toEqual(["yesterday", "yesterday"]);
  });

  it("is not called expiring while the backfill has not reached it yet", async () => {
    const fixture = setup();
    fixture.data.add(events("a", 9_000, (index) => ({ path: `/${index}` })));
    fixture.data.add(Array.from({ length: 36_000 }, (_, index) => ({ tenant: `c${index % 9_000}`, at: IN_DAY })));

    await runRollupTick(fixture.env, NOON);

    expect(closedDays(fixture)).toEqual([YESTERDAY]);
    expect(lateRows(fixture)).toEqual([]);
  }, 30_000);
});

describe("a day too large to read whole", () => {
  const name = (kind: string, index: number) => `${kind}${String(index).padStart(4, "0")}`;
  const pagesOf = (fixture: Fixture, tenant: string) => parseDayBreakdowns(rowOf(fixture, tenant).breakdowns);
  /** The academies whose totals are not exact, or whose pages do not add up to them. */
  function inexact(fixture: Fixture, academies: readonly { id: string; paths: number; home?: number }[]): string[] {
    const rows = new Map(stored(fixture).map((row) => [row.tenant_id, row]));
    return academies
      .filter(({ id, paths, home = 0 }) => {
        const row = rows.get(id);
        if (row === undefined || row.views !== paths + home) return true;
        const day = parseDayBreakdowns(row.breakdowns);
        return day.pages.reduce((total, entry) => total + entry[1], 0) + day.other.pages !== paths + home;
      })
      .map(({ id }) => id);
  }

  // Neither where its id sorts nor how short the others' paths are on average may cost a normal academy its lists.
  it.each(["a-normal", "z-normal"])("lists every %s academy whole beside 250 with long lists of the longest paths", async (kind) => {
    const fixture = setup();
    onlyOpen(fixture, [YESTERDAY]);
    const heavy = Array.from({ length: 250 }, (_, i) => ({ id: name("heavy", i), paths: 1_900, length: 2_048, home: 10_000 }));
    const normal = Array.from({ length: 200 }, (_, i) => ({ id: name(kind, i), paths: 3 }));
    const fleet = pagesFleet([...heavy, ...normal]);
    fixture.sql.answer = fleet.answer;

    await runRollupTick(fixture.env);

    expect(closedDays(fixture)).toEqual([YESTERDAY]);
    expect(inexact(fixture, [...heavy, ...normal])).toEqual([]);
    for (const { id } of normal) {
      expect(pagesOf(fixture, id).pages.map((entry) => entry[0])).toEqual(["/0/xxxxx", "/1/xxxxx", "/2/xxxxx"]);
      expect(pagesOf(fixture, id).partial).toBeUndefined();
    }
    // The heavy ones all keep their largest page, and those not read whole say so.
    expect(heavy.every(({ id }) => pagesOf(fixture, id).pages[0]?.[1] === 10_000)).toBe(true);
    expect(heavy.filter(({ id }) => pagesOf(fixture, id).partial?.includes("pages")).length).toBeGreaterThan(0);
    // (32 KiB hold some sixty paths this long.)
    expect(heavy.every(({ id }) => pagesOf(fixture, id).pages.length > 50 || pagesOf(fixture, id).partial)).toBe(true);
    // One answer may pass a bound, never more.
    expect(fleet.sent.rows).toBeLessThanOrEqual(310_000);
    expect(fleet.sent.characters).toBeLessThanOrEqual(66_000_000);
    expect(fixture.sql.sql.length).toBeLessThanOrEqual(300);
    expect(signals(fixture)).toEqual([]);
  }, 60_000);

  it("leaves the academy with the longest list its largest pages when others use up the day", async () => {
    const fixture = setup();
    onlyOpen(fixture, [YESTERDAY]);
    const long = Array.from({ length: 350 }, (_, i) => ({ id: name("long", i), paths: 2_001 }));
    const biggest = { id: "real-big", paths: 2_500, home: 900 };
    const fleet = pagesFleet([...long, biggest, { id: "normal", paths: 3 }]);
    fixture.sql.answer = fleet.answer;

    await runRollupTick(fixture.env);

    expect(closedDays(fixture)).toEqual([YESTERDAY]);
    expect(inexact(fixture, [...long, biggest, { id: "normal", paths: 3 }])).toEqual([]);
    expect(pagesOf(fixture, "real-big").pages[0]).toEqual(["/", 900, 1]);
    expect(pagesOf(fixture, "real-big").partial).toEqual(["pages"]);
    expect(pagesOf(fixture, "normal").pages).toHaveLength(3);
    // The day's 300 statements, less the totals, five lists, the sizes and one group, read 292 of them alone.
    expect(fixture.sql.sql).toHaveLength(300);
    const line = JSON.parse(logged.find((entry) => entry.includes("analytics_rollup_lists_shortened"))!);
    expect(line).toMatchObject({ day: YESTERDAY, lists: 351 - 292 });
    expect(logged.join("\n")).not.toContain("long00");
  }, 60_000);

  // The flood's lists are a little shorter than the target's, and its rows outnumber the target's in the first answer.
  it.each([
    { flood: 99, paths: 1_900, target: 2_500 },
    { flood: 180, paths: 600, target: 601 },
  ])("reads the top pages of an academy with $target paths beside $flood flooded with $paths", async ({ flood, paths, target }) => {
    const fixture = setup();
    onlyOpen(fixture, [YESTERDAY]);
    const heavy = Array.from({ length: flood }, (_, i) => ({ id: name("a-flood", i), paths, length: 2_048 }));
    const fleet = pagesFleet([...heavy, { id: "z-target", paths: target }]);
    fixture.sql.answer = fleet.answer;

    await runRollupTick(fixture.env);

    expect(closedDays(fixture)).toEqual([YESTERDAY]);
    expect(pagesOf(fixture, "z-target").pages).toHaveLength(100);
    expect(inexact(fixture, [...heavy, { id: "z-target", paths: target }])).toEqual([]);
  }, 60_000);

  it("reads one academy's pages before another's second flooded list", async () => {
    const fixture = setup();
    onlyOpen(fixture, [YESTERDAY]);
    const heavy = Array.from({ length: 150 }, (_, i) => ({ id: name("a-flood", i), paths: 2_001 }));
    const fleet = pagesFleet([...heavy, { id: "z-target", paths: 2_500 }]);
    fixture.sql.answer = (statement) => {
      if (!statement.includes("blob12")) return fleet.answer(statement);
      // Their events are as many as their pages, and shorter lists than the target's pages.
      if (statement.includes("keys0")) return heavy.map(({ id }) => ({ index1: id, views: 2_001, keys0: 2_001 }));
      return Array.from({ length: Number(/LIMIT (\d+)/.exec(statement)![1]) }, (_, i) => ({ index1: heavy[i % 150]!.id, blob12: `e${i}`, views: 1, visitors: 1 }));
    };

    await runRollupTick(fixture.env);

    expect(fixture.sql.sql).toHaveLength(300);
    expect(pagesOf(fixture, "z-target").pages).toHaveLength(100);
  }, 60_000);

  it("reads a long list, and thousands of tiny ones by the hundred, in a fleet of 9,000", async () => {
    const fixture = setup();
    onlyOpen(fixture, [YESTERDAY]);
    const tiny = Array.from({ length: 9_000 }, (_, i) => ({ id: `t${String(i).padStart(23, "0")}`, paths: 3 }));
    const fleet = pagesFleet([...tiny, { id: "z-long", paths: 2_500 }]);
    fixture.sql.answer = fleet.answer;

    await runRollupTick(fixture.env);

    expect(closedDays(fixture)).toEqual([YESTERDAY]);
    expect(pagesOf(fixture, "z-long").pages).toHaveLength(100);
    expect(stored(fixture).filter((row) => parseDayBreakdowns(row.breakdowns).pages.length < 3)).toEqual([]);
    expect(fixture.sql.sql.length).toBeLessThan(50);
  }, 60_000);

  it("stops at the day's row bound, short of the longer lists", async () => {
    const fixture = setup();
    onlyOpen(fixture, [YESTERDAY]);
    const fleet = pagesFleet(Array.from({ length: 400 }, (_, i) => ({ id: name("even", i), paths: 1_800 })));
    fixture.sql.answer = fleet.answer;

    await runRollupTick(fixture.env);

    expect(closedDays(fixture)).toEqual([YESTERDAY]);
    // One answer may pass the bound, never more.
    expect(fleet.sent.rows).toBeGreaterThan(280_000);
    expect(fleet.sent.rows).toBeLessThanOrEqual(310_000);
    const cut = stored(fixture).filter((row) => parseDayBreakdowns(row.breakdowns).partial?.includes("pages"));
    expect(cut.length).toBeGreaterThan(200);
    // The rows and statements held back for them still read a hundred more.
    expect(fixture.sql.sql.filter((statement) => statement.includes("LIMIT 200")).length).toBeGreaterThanOrEqual(100);
  }, 60_000);

  it("reads devices before any other list again, and never leaves the day open for them", async () => {
    const fixture = setup();
    onlyOpen(fixture, [YESTERDAY]);
    // One page and two devices each, so by its rows alone the pages list would go first.
    // 64-character ids: about 125 to a statement, so 40,000 academies take more statements than a day has.
    const id = (index: number) => `t${String(index).padStart(63, "0")}`;
    const academies = Array.from({ length: 40_000 }, (_, index) => id(index));
    fixture.sql.answer = (statement): AnalyticsRow[] => {
      const after = /index1 > '([^']*)'/.exec(statement)?.[1] ?? "";
      const named = /index1 IN \(([^)]*)\)/.exec(statement)?.[1]?.split(", ").map((quoted) => quoted.slice(1, -1));
      const wanted = named ?? academies.slice(after === "" ? 0 : Number(after.slice(1)) + 1).slice(0, 10_000);
      if (statement.includes("time_count")) return wanted.map((index1) => ({ index1, views: 2, visitors: 2, time_sum: 0, time_count: 0 }));
      if (statement.includes("keys0")) return [["blob6", 2], ["blob2", 1]].flatMap(([column, keys0]) => (statement.includes(String(column)) ? wanted.map((index1) => ({ index1, views: 2, keys0: keys0! })) : []));
      const [column, values] = statement.includes("blob6") ? ["blob6", ["Desktop", "Mobile"]] : ["path", ["/"]];
      if (!statement.includes("blob6") && !statement.includes("blob2")) return [];
      return wanted.flatMap((index1) => values.map((value) => ({ index1, [column]: value, views: 2 / values.length, visitors: 1 }))).slice(0, 10_000);
    };

    await runRollupTick(fixture.env);

    expect(closedDays(fixture)).toEqual([YESTERDAY]);
    expect(fixture.sql.sql.find((statement) => statement.includes("index1 IN"))).toContain("blob6");
    const days = stored(fixture).map((row) => parseDayBreakdowns(row.breakdowns));
    expect(days).toHaveLength(40_000);
    expect(days.filter((day) => day.devices.length < 2 && !day.partial?.includes("devices"))).toEqual([]);
    expect(days.some((day) => day.partial?.includes("devices"))).toBe(true);
  }, 60_000);

  it("is left open only when its totals cannot be read", async () => {
    const fixture = setup();
    onlyOpen(fixture, [YESTERDAY]);
    let next = 0;
    fixture.sql.answer = (): AnalyticsRow[] =>
      Array.from({ length: 10_000 }, () => ({ index1: `t${String((next += 1)).padStart(9, "0")}`, views: 1, visitors: 1, time_sum: 0, time_count: 0 }));

    await runRollupTick(fixture.env);

    expect(closedDays(fixture)).toEqual([]);
    expect(stored(fixture)).toEqual([]);
    expect(fixture.sql.sql.every((statement) => statement.includes("time_count"))).toBe(true);
    expect(signals(fixture)).toEqual(["analytics-rollup-late:yesterday"]);
  }, 30_000);
});
