// ─── A Day's Reads ───────────────────────────────────────────────────────────
// Six grouped statements over every academy of the environment, one after the
// other, straight through the binding: none of the dashboards' cache, last-good
// store or lease. An answer that reaches the row limit may be cut, so it is read
// again in parts, by academy id range, until every part is below the limit.

import type { Env } from "@/env.ts";
import { DAY_MS, dayStart } from "@/lib/day.ts";
import { datasetSource, escapeSql, fetchAnalyticsEngine } from "@/lib/query.ts";
import { AnalyticsEngineQueryError } from "@/lib/query-failures.ts";
import type { AnalyticsEngineResponse } from "@/lib/schema.ts";
import { SAFE_TENANT_ID } from "@/lib/utils.ts";

export type Row = AnalyticsEngineResponse["data"][number];

/** The most rows the binding's dialect returns. */
const ROW_LIMIT = 10_000;
/** Parts the academies of a full answer are split into: one split covers a list of several times the row limit. */
const PARTS = 8;
/**
 * Statements one tick and one day may cost (a day costs six when nothing is split). They bound a split that would not
 * end, and leave a day that fails that way room for the others.
 */
export const TICK_STATEMENT_LIMIT = 150;
const DAY_STATEMENT_LIMIT = 100;

type ListName = "pages" | "referrers" | "geo" | "devices" | "events";

const VISITS = "COUNT(*) AS views, COUNT(DISTINCT blob3) AS visitors";
const PAGEVIEWS = "blob11 = 'pageview'";
const LISTS: Readonly<Record<ListName, { columns: string; counts: string; filter: string }>> = {
  pages: { columns: "blob2", counts: VISITS, filter: PAGEVIEWS },
  referrers: {
    columns: "blob7, blob8, blob9, blob10",
    counts: "COUNT(*) AS views",
    filter: `${PAGEVIEWS} AND (blob7 != '' OR blob8 != '' OR blob9 != '' OR blob10 != '')`,
  },
  geo: { columns: "blob4, blob5", counts: VISITS, filter: PAGEVIEWS },
  devices: { columns: "blob6", counts: VISITS, filter: PAGEVIEWS },
  events: { columns: "blob12", counts: VISITS, filter: "blob11 = 'event'" },
};

/** The academies a statement is cut to: `only` one, or those after `after`, up to `upTo` and before `below`. */
interface IdRange {
  only?: string;
  after?: string;
  upTo?: string;
  below?: string;
}

function contains({ only, after, upTo, below }: IdRange, id: string): boolean {
  if (only !== undefined) return id === only;
  return (
    (after === undefined || id > after) && (upTo === undefined || id <= upTo) && (below === undefined || id < below)
  );
}

function rangeFilter({ only, after, upTo, below }: IdRange): string {
  return [
    ["=", only],
    [">", after],
    ["<=", upTo],
    ["<", below],
  ]
    .map(([operator, id]) => (id === undefined ? "" : ` AND index1 ${operator} '${escapeSql(id)}'`))
    .join("");
}

const instant = (at: number): string => `${new Date(at).toISOString().slice(0, 19)}Z`;

/** The dialect rejects `toDateTime()` in a time filter, so the bounds are ISO literals. */
function within(day: string): string {
  return `timestamp >= '${instant(dayStart(day))}' AND timestamp < '${instant(dayStart(day) + DAY_MS)}'`;
}

/** `visitors` is counted over pageview and beacon rows, exactly as in the dashboard's overview. */
function totalsSql(source: string, day: string, range: IdRange): string {
  return `
    SELECT
      index1,
      countIf(blob11 = 'pageview') AS views,
      COUNT(DISTINCT blob3) AS visitors,
      sumIf(double2, blob11 = 'beacon') AS time_sum,
      countIf(blob11 = 'beacon') AS time_count
    FROM ${source}
    WHERE (blob11 = 'pageview' OR blob11 = 'beacon') AND ${within(day)}${rangeFilter(range)}
    GROUP BY index1
    ORDER BY index1 ASC
    LIMIT ${ROW_LIMIT}
  `;
}

function listSql(source: string, name: ListName, day: string, range: IdRange): string {
  const { columns, counts, filter } = LISTS[name];
  return `
    SELECT index1, ${columns}, ${counts}
    FROM ${source}
    WHERE ${filter} AND ${within(day)}${rangeFilter(range)}
    GROUP BY index1, ${columns}
    ORDER BY views DESC
    LIMIT ${ROW_LIMIT}
  `;
}

type Ask = (sql: string) => Promise<Row[]>;

/** Every academy's totals, paged by id: the answer is ordered by it, one row each. */
async function readTotals(ask: Ask, source: string, day: string): Promise<Row[]> {
  const rows: Row[] = [];
  let after: string | undefined;
  for (;;) {
    const page = await ask(totalsSql(source, day, { after }));
    for (const row of page) rows.push(row);
    if (page.length < ROW_LIMIT) return rows;
    // Only a safe id is written back into a statement; rows after it come again and are skipped again.
    let last: string | undefined;
    for (let index = page.length - 1; index >= 0 && last === undefined; index -= 1) {
      const id = page[index]!.index1;
      if (typeof id === "string" && SAFE_TENANT_ID.test(id)) last = id;
    }
    if (last === undefined || (after !== undefined && last <= after)) {
      throw new Error("The totals could not be paged");
    }
    after = last;
  }
}

/**
 * Ranges that together cover `range`, each with fewer of the academies known in
 * it. One known academy is read alone, and whatever lies on either side of it.
 */
function split(range: IdRange, known: readonly string[]): IdRange[] {
  if (known.length === 0) throw new Error("A full answer could not be split");
  if (known.length === 1) {
    const only = known[0]!;
    return [{ only }, { after: range.after, below: only }, { after: only, upTo: range.upTo, below: range.below }];
  }
  const size = Math.ceil(known.length / PARTS);
  const parts: IdRange[] = [];
  let after = range.after;
  for (let end = size - 1; end < known.length - 1; end += size) {
    parts.push({ after, upTo: known[end] });
    after = known[end];
  }
  parts.push({ after, upTo: range.upTo, below: range.below });
  return parts;
}

interface ListRead {
  rows: Row[];
  /** Academies whose own answer the engine cut: only their largest rows are here. */
  cut: Set<string>;
}

async function readList(ask: Ask, sql: (range: IdRange) => string, academies: readonly string[]): Promise<ListRead> {
  const rows: Row[] = [];
  const cut = new Set<string>();
  const pending: IdRange[] = [{}];
  for (let range = pending.pop(); range !== undefined; range = pending.pop()) {
    const page = await ask(sql(range));
    if (page.length >= ROW_LIMIT) {
      if (range.only === undefined) {
        const known = new Set(academies);
        for (const row of page) {
          if (typeof row.index1 === "string" && SAFE_TENANT_ID.test(row.index1)) known.add(row.index1);
        }
        const inRange = range;
        pending.push(...split(range, [...known].filter((id) => contains(inRange, id)).sort()));
        continue;
      }
      cut.add(range.only);
    }
    for (const row of page) rows.push(row);
  }
  return { rows, cut };
}

export interface DayRead extends Record<ListName, ListRead> {
  totals: Row[];
}

/** What a tick has cost so far, days that failed included. */
export interface Spent {
  statements: number;
  /** Rows the binding returned, which is what a close costs in CPU. */
  rows: number;
}

/** Everything a day's rows are made of. A refused statement throws: a part of a day is never a day. */
export async function readDay(env: Env, day: string, spent: Spent): Promise<DayRead> {
  const binding = env.ANALYTICS_SQL;
  if (!binding) {
    throw new AnalyticsEngineQueryError("permanent", "The ANALYTICS_SQL binding is not configured");
  }
  const source = datasetSource(env);
  const limit = Math.min(spent.statements + DAY_STATEMENT_LIMIT, TICK_STATEMENT_LIMIT);
  const ask: Ask = async (sql) => {
    if (spent.statements >= limit) throw new Error("The day needs more statements than are left to it");
    spent.statements += 1;
    const { data } = await fetchAnalyticsEngine(binding, sql);
    spent.rows += data.length;
    return data;
  };

  const totals = await readTotals(ask, source, day);
  const academies = totals.flatMap(({ index1 }) =>
    typeof index1 === "string" && SAFE_TENANT_ID.test(index1) ? [index1] : [],
  );
  const list = (name: ListName) => readList(ask, (range) => listSql(source, name, day, range), academies);
  const pages = await list("pages");
  const referrers = await list("referrers");
  const geo = await list("geo");
  const devices = await list("devices");
  const events = await list("events");
  return { totals, pages, referrers, geo, devices, events };
}
