// ─── A Day's Reads ───────────────────────────────────────────────────────────
// Six grouped statements over every academy of the environment, one after the
// other, straight through the binding: none of the dashboards' cache, last-good
// store or lease. Rows are handed on as they arrive, never all held.
//
// Collect is public, so anyone can make one academy's list endlessly long. A full
// answer is therefore followed by one that counts each academy's share of the
// list: a very long one is read alone, for its top rows only, and the others in
// academy id ranges sized to fit one answer.

import type { Env } from "@/env.ts";
import { DAY_MS, dayStart } from "@/lib/day.ts";
import { datasetSource, escapeSql, fetchAnalyticsEngine } from "@/lib/query.ts";
import { AnalyticsEngineQueryError } from "@/lib/query-failures.ts";
import type { AnalyticsEngineResponse } from "@/lib/schema.ts";
import { SAFE_TENANT_ID } from "@/lib/utils.ts";

export type Row = AnalyticsEngineResponse["data"][number];

/** The most rows the binding's dialect returns. */
const ROW_LIMIT = 10_000;
/** An academy that may have more rows than this in a list is read alone: far above any stored list. */
const ALONE_ABOVE = 2_000;
/** The rows taken of an academy read alone: five times the longest stored list, for paths that become one when cut. */
const ALONE_ROWS = 500;
/** Rows one range may hold: below the limit, for rows that arrive between the count and the read. */
const RANGE_ROWS = 9_000;
/** Academies a range leaves out by name, which keeps a statement within its 10 KiB. */
const RANGE_SKIPS = 100;
/** Academies read alone in one day; a further one's list is only counted, in `other`. */
const ALONE_PER_DAY = 60;

// What one day and one tick may cost, whatever is in them (`limits.cpu_ms`). A day past its own bound fails and leaves
// the tick's other days the rest.
export const TICK_STATEMENT_LIMIT = 200;
const DAY_STATEMENT_LIMIT = 150;
/** Once the days a tick has closed have read this many rows, its next day waits for the next tick. */
export const TICK_ROWS = 30_000;
const DAY_ROW_LIMIT = 400_000;
export const TICK_ROW_LIMIT = DAY_ROW_LIMIT + TICK_ROWS;
/** Characters of the text columns a day's answers may carry. */
const DAY_TEXT_LIMIT = 100_000_000;

export type ListName = "pages" | "referrers" | "geo" | "devices" | "events";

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

/** A row without its figure is a failed read, never a zero. */
export function amount(row: Row, column: string): number {
  const value = Number(row[column]);
  if (!Number.isFinite(value) || value < 0) {
    throw new AnalyticsEngineQueryError("permanent", "A rollup row lacks a figure");
  }
  return value;
}

/** The academies a statement is cut to: `only` one, or those after `after`, up to `upTo`, before `below`, less `skip`. */
interface IdRange {
  only?: string;
  after?: string;
  upTo?: string;
  below?: string;
  skip?: readonly string[];
}

function contains({ after, upTo, below, skip }: IdRange, id: string): boolean {
  return (
    (after === undefined || id > after) &&
    (upTo === undefined || id <= upTo) &&
    (below === undefined || id < below) &&
    !skip?.includes(id)
  );
}

const quoted = (id: string): string => `'${escapeSql(id)}'`;

function rangeFilter({ only, after, upTo, below, skip = [] }: IdRange): string {
  const bounds = [
    ["=", only],
    [">", after],
    ["<=", upTo],
    ["<", below],
  ]
    .map(([operator, id]) => (id === undefined ? "" : ` AND index1 ${operator} ${quoted(id)}`))
    .join("");
  return skip.length === 0 ? bounds : `${bounds} AND index1 NOT IN (${skip.map(quoted).join(", ")})`;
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

function listSql(source: string, name: ListName, day: string, range: IdRange, limit: number): string {
  const { columns, counts, filter } = LISTS[name];
  return `
    SELECT index1, ${columns}, ${counts}
    FROM ${source}
    WHERE ${filter} AND ${within(day)}${rangeFilter(range)}
    GROUP BY index1, ${columns}
    ORDER BY views DESC
    LIMIT ${limit}
  `;
}

/** Each academy's share of a list: all its views, and the distinct values of each of the list's columns. */
function sizesSql(source: string, name: ListName, day: string, range: IdRange): string {
  const { columns, filter } = LISTS[name];
  const distinct = columns.split(", ").map((column, index) => `COUNT(DISTINCT ${column}) AS keys${index}`);
  return `
    SELECT index1, COUNT(*) AS views, ${distinct.join(", ")}
    FROM ${source}
    WHERE ${filter} AND ${within(day)}${rangeFilter(range)}
    GROUP BY index1
    ORDER BY index1 ASC
    LIMIT ${ROW_LIMIT}
  `;
}

type Ask = (sql: string) => Promise<Row[]>;

/** A statement with one row per academy, ordered by id, read to its end. */
async function readByAcademy(ask: Ask, sql: (range: IdRange) => string): Promise<Row[]> {
  const rows: Row[] = [];
  let after: string | undefined;
  for (;;) {
    const page = await ask(sql({ after }));
    for (const row of page) rows.push(row);
    if (page.length < ROW_LIMIT) return rows;
    // Only a safe id is written back into a statement; rows after it come again and are skipped again.
    let last: string | undefined;
    for (let index = page.length - 1; index >= 0 && last === undefined; index -= 1) {
      const id = page[index]!.index1;
      if (typeof id === "string" && SAFE_TENANT_ID.test(id)) last = id;
    }
    if (last === undefined || (after !== undefined && last <= after)) {
      throw new Error("The academies could not be paged");
    }
    after = last;
  }
}

/** One academy's share of a list: all of its views, and the most rows it can have. */
interface ListSize {
  id: string;
  views: number;
  rows: number;
}

async function readSizes(ask: Ask, source: string, name: ListName, day: string): Promise<ListSize[]> {
  const columns = LISTS[name].columns.split(", ");
  const rows = await readByAcademy(ask, (range) => sizesSql(source, name, day, range));
  return rows.flatMap((row) => {
    const id = row.index1;
    if (typeof id !== "string" || !SAFE_TENANT_ID.test(id)) return [];
    const views = amount(row, "views");
    // No more rows than events, nor than the combinations of the columns' values.
    const combinations = columns.reduce((product, _, index) => product * amount(row, `keys${index}`), 1);
    return [{ id, views, rows: Math.min(views, combinations) }];
  });
}

/** Ranges that cover every id, each fitting one answer, leaving out the academies of `alone`. */
function ranges(sizes: readonly ListSize[], alone: ReadonlySet<string>): IdRange[] {
  const parts: IdRange[] = [];
  let after: string | undefined;
  let last: string | undefined;
  let rows = 0;
  let skip: string[] = [];
  for (const size of sizes) {
    const skipped = alone.has(size.id);
    if (last !== undefined && (skipped ? skip.length === RANGE_SKIPS : rows + size.rows > RANGE_ROWS)) {
      parts.push({ after, upTo: last, skip });
      after = last;
      rows = 0;
      skip = [];
    }
    if (skipped) skip.push(size.id);
    else rows += size.rows;
    last = size.id;
  }
  parts.push({ after, skip });
  return parts;
}

/** What a day's reads are handed to, as they arrive. */
export interface DaySink {
  /** One academy's figures. */
  total(row: Row): void;
  row(list: ListName, row: Row): void;
  /** The list of `id` is not given whole: `views` counts all of it. */
  partial(list: ListName, id: string, views: number): void;
}

/** What a tick has cost so far, days that failed included. */
export interface Spent {
  statements: number;
  /** Rows the binding returned, which is what a close costs in CPU. */
  rows: number;
}

interface DayReader {
  ask: Ask;
  source: string;
  day: string;
  sink: DaySink;
  /** Academies still to be read alone, and lists left out because none were. */
  aloneLeft: number;
  leftOut: number;
}

async function readList(reader: DayReader, name: ListName): Promise<void> {
  const { ask, source, day, sink } = reader;
  const read = (range: IdRange, limit: number = ROW_LIMIT) => ask(listSql(source, name, day, range, limit));
  const take = (rows: readonly Row[]) => {
    for (const row of rows) sink.row(name, row);
  };
  const whole = await read({});
  if (whole.length < ROW_LIMIT) return take(whole);

  const sizes = await readSizes(ask, source, name, day);
  const readAlone = async (size: ListSize) => {
    sink.partial(name, size.id, size.views);
    if (reader.aloneLeft === 0) {
      reader.leftOut += 1;
      return;
    }
    reader.aloneLeft -= 1;
    take(await read({ only: size.id }, ALONE_ROWS));
  };
  // The shortest first: at the day's bound it is the longest lists, the likeliest floods, that go unread.
  const long = sizes.filter((size) => size.rows > ALONE_ABOVE).sort((a, b) => a.rows - b.rows);
  for (const size of long) await readAlone(size);

  const pending = ranges(sizes, new Set(long.map((size) => size.id)));
  for (let range = pending.pop(); range !== undefined; range = pending.pop()) {
    const page = await read(range);
    if (page.length < ROW_LIMIT) {
      take(page);
      continue;
    }
    // Rows arrived since the count: cut the range by the academies known in it.
    const known = new Set(sizes.map((size) => size.id));
    for (const row of page) {
      if (typeof row.index1 === "string" && SAFE_TENANT_ID.test(row.index1)) known.add(row.index1);
    }
    const inRange = range;
    const ids = [...known].filter((id) => contains(inRange, id)).sort();
    if (ids.length > 1) {
      const middle = ids[Math.ceil(ids.length / 2) - 1]!;
      pending.push({ ...range, upTo: middle, below: undefined }, { ...range, after: middle });
      continue;
    }
    const size = sizes.find((candidate) => candidate.id === ids[0]);
    if (size === undefined) throw new Error("A full answer could not be split");
    await readAlone(size);
    pending.push({ ...range, upTo: undefined, below: size.id }, { ...range, after: size.id });
  }
}

function textLength(rows: readonly Row[]): number {
  let length = 0;
  for (const row of rows) {
    for (const column in row) {
      const value = row[column];
      if (typeof value === "string") length += value.length;
    }
  }
  return length;
}

/**
 * Hands `sink` everything a day's rows are made of, and says how many lists were left out. A refused statement or a
 * passed bound throws: a part of a day is never a day.
 */
export async function readDay(env: Env, day: string, spent: Spent, sink: DaySink): Promise<{ leftOut: number }> {
  const binding = env.ANALYTICS_SQL;
  if (!binding) {
    throw new AnalyticsEngineQueryError("permanent", "The ANALYTICS_SQL binding is not configured");
  }
  const source = datasetSource(env);
  const statementLimit = Math.min(spent.statements + DAY_STATEMENT_LIMIT, TICK_STATEMENT_LIMIT);
  const rowLimit = Math.min(spent.rows + DAY_ROW_LIMIT, TICK_ROW_LIMIT);
  let characters = 0;
  const tooLarge = () => new Error("The day is larger than one close may read");
  const ask: Ask = async (sql) => {
    if (spent.statements >= statementLimit) throw tooLarge();
    spent.statements += 1;
    const { data } = await fetchAnalyticsEngine(binding, sql);
    spent.rows += data.length;
    characters += textLength(data);
    if (spent.rows > rowLimit || characters > DAY_TEXT_LIMIT) throw tooLarge();
    return data;
  };

  for (const row of await readByAcademy(ask, (range) => totalsSql(source, day, range))) sink.total(row);
  const reader: DayReader = { ask, source, day, sink, aloneLeft: ALONE_PER_DAY, leftOut: 0 };
  for (const name of Object.keys(LISTS) as ListName[]) await readList(reader, name);
  return { leftOut: reader.leftOut };
}
