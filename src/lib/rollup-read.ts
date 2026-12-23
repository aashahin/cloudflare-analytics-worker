// ─── A Day's Reads ───────────────────────────────────────────────────────────
// Six grouped statements over every academy of the environment, one after the
// other, straight through the binding: none of the dashboards' cache, last-good
// store or lease. Rows are handed on as they arrive, never all held.
//
// Collect is public, so anyone can make academies' lists endlessly long. A full
// answer is therefore followed by one that measures each academy's share of the
// list. The heaviest shares are read alone, for their top rows only or not at
// all, and the others in academy id ranges sized to fit one answer: a day is
// closed with every academy's totals whatever its lists hold.

import type { Env } from "@/env.ts";
import { DAY_MS, dayStart } from "@/lib/day.ts";
import { PATH_MAX_LENGTH } from "@/lib/day-breakdowns.ts";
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
/** Paths are cut in the statement, past the stored length, so that the stored cut can still step back to a whole character. */
const PATH_CUT = PATH_MAX_LENGTH + 8;

// What one day may cost, whatever is in it (`limits.cpu_ms`), and what a tick may cost in statements. The totals must
// fit a day's bounds; lists give way to them.
const TICK_STATEMENT_LIMIT = 200;
const DAY_STATEMENT_LIMIT = 150;
/** Once the days a tick has closed have read this many rows, its next day waits for the next tick. */
export const TICK_ROWS = 30_000;
const DAY_ROW_LIMIT = 300_000;
/** Characters of the text columns a day's answers may carry. */
const DAY_TEXT_LIMIT = 60_000_000;

export type ListName = "pages" | "referrers" | "geo" | "devices" | "events";

interface List {
  columns: readonly string[];
  /** What the statement selects for `columns`, and the names it groups them by. */
  select: string;
  group: string;
  counts: string;
  /** The rows the list counts: of one type, and less than all of them for referrers. */
  type: string;
  filter: string;
}

const VISITS = "COUNT(*) AS views, COUNT(DISTINCT blob3) AS visitors";
const PAGEVIEWS = "blob11 = 'pageview'";
const EVENTS = "blob11 = 'event'";

const plain = (columns: readonly string[], counts = VISITS, type = PAGEVIEWS, filter = type): List => ({
  columns,
  select: columns.join(", "),
  group: columns.join(", "),
  counts,
  type,
  filter,
});

const LISTS: Readonly<Record<ListName, List>> = {
  pages: { ...plain(["blob2"]), select: `substring(blob2, 1, ${PATH_CUT}) AS path`, group: "path" },
  referrers: plain(
    ["blob7", "blob8", "blob9", "blob10"],
    "COUNT(*) AS views",
    PAGEVIEWS,
    `${PAGEVIEWS} AND (blob7 != '' OR blob8 != '' OR blob9 != '' OR blob10 != '')`,
  ),
  geo: plain(["blob4", "blob5"]),
  devices: plain(["blob6"]),
  events: plain(["blob12"], VISITS, EVENTS),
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
  const { select, group, counts, filter } = LISTS[name];
  return `
    SELECT index1, ${select}, ${counts}
    FROM ${source}
    WHERE ${filter} AND ${within(day)}${rangeFilter(range)}
    GROUP BY index1, ${group}
    ORDER BY views DESC
    LIMIT ${limit}
  `;
}

/** Each academy's share of a list: all its views, and the distinct values and the text of each of its columns. */
function sizesSql(source: string, name: ListName, day: string, range: IdRange): string {
  const { columns, type, filter } = LISTS[name];
  const measures = columns.flatMap((column, index) => [
    `COUNT(DISTINCT ${column}) AS keys${index}`,
    `sumIf(length(${column}), ${type}) AS chars${index}`,
  ]);
  return `
    SELECT index1, COUNT(*) AS views, ${measures.join(", ")}
    FROM ${source}
    WHERE ${filter} AND ${within(day)}${rangeFilter(range)}
    GROUP BY index1
    ORDER BY index1 ASC
    LIMIT ${ROW_LIMIT}
  `;
}

/** Answers with the rows, or throws. */
type Read = (sql: string) => Promise<Row[]>;

/** A statement with one row per academy, ordered by id, read to its end. */
async function readByAcademy(read: Read, sql: (range: IdRange) => string): Promise<Row[]> {
  const rows: Row[] = [];
  let after: string | undefined;
  for (;;) {
    const page = await read(sql({ after }));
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

/** One academy's share of a list: all of its views, and the most rows and about how much text it can have. */
interface Share {
  list: ListName;
  id: string;
  views: number;
  rows: number;
  chars: number;
}

async function readShares(read: Read, source: string, name: ListName, day: string): Promise<Share[]> {
  const rows = await readByAcademy(read, (range) => sizesSql(source, name, day, range));
  return rows.flatMap((row) => {
    const id = row.index1;
    if (typeof id !== "string" || !SAFE_TENANT_ID.test(id)) return [];
    const views = amount(row, "views");
    // No more rows than events, nor than the combinations of the columns' values.
    let combinations = 1;
    let text = 0;
    for (let index = 0; index < LISTS[name].columns.length; index += 1) {
      combinations *= amount(row, `keys${index}`);
      text += amount(row, `chars${index}`);
    }
    const length = text / Math.max(views, 1);
    const held = Math.min(views, combinations);
    const chars = held * (id.length + (name === "pages" ? Math.min(length, PATH_CUT) : length));
    return [{ list: name, id, views, rows: held, chars }];
  });
}

/**
 * The shares not to be read in ranges, the lightest first: every one past `ALONE_ABOVE`, then the heaviest of the rest
 * until what is left fits the rows and the text the day still has.
 */
function heavyShares(shares: readonly Share[], rowsRoom: number, textRoom: number): Share[] {
  const weight = ({ rows, chars }: Share) => Math.max(rows / rowsRoom, chars / textRoom);
  const ordered = [...shares].sort((a, b) => weight(a) - weight(b));
  const heavy = new Set(ordered.filter((share) => share.rows > ALONE_ABOVE));
  let rows = 0;
  let chars = 0;
  for (const share of ordered) {
    if (heavy.has(share)) continue;
    rows += share.rows;
    chars += share.chars;
  }
  for (let index = ordered.length - 1; index >= 0 && (rows > rowsRoom || chars > textRoom); index -= 1) {
    const share = ordered[index]!;
    if (heavy.has(share)) continue;
    heavy.add(share);
    rows -= share.rows;
    chars -= share.chars;
  }
  return ordered.filter((share) => heavy.has(share));
}

/** Ranges that cover every id, each fitting one answer, leaving out the academies of `skipped`. */
function ranges(shares: readonly Share[], skipped: ReadonlySet<string>): IdRange[] {
  const parts: IdRange[] = [];
  let after: string | undefined;
  let last: string | undefined;
  let rows = 0;
  let skip: string[] = [];
  // A range that only spans academies left out holds nothing to ask for.
  const close = (upTo?: string) => {
    if (rows > 0 || skip.length < RANGE_SKIPS) parts.push({ after, upTo, skip });
  };
  for (const share of shares) {
    const left = skipped.has(share.id);
    if (last !== undefined && (left ? skip.length === RANGE_SKIPS : rows + share.rows > RANGE_ROWS)) {
      close(last);
      after = last;
      rows = 0;
      skip = [];
    }
    if (left) skip.push(share.id);
    else rows += share.rows;
    last = share.id;
  }
  close();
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

/** A day is started only when the tick can give it all of its bounds: a day short of them would lose lists for good. */
export function canStartDay({ statements, rows }: Spent): boolean {
  return statements <= TICK_STATEMENT_LIMIT - DAY_STATEMENT_LIMIT && rows < DAY_ROW_LIMIT;
}

interface DayReader {
  /** Answers with `undefined`, and asks nothing, once the day's bounds are spent. */
  ask: (sql: string) => Promise<Row[] | undefined>;
  source: string;
  day: string;
  sink: DaySink;
  /** Shares still to be read alone. */
  alone: Share[];
  /** Lists nothing was read of. */
  leftOut: number;
}

function take({ sink }: DayReader, name: ListName, rows: readonly Row[]): void {
  for (const row of rows) sink.row(name, row);
}

function leaveOut(reader: DayReader, { list, id, views }: Share): void {
  reader.sink.partial(list, id, views);
  reader.leftOut += 1;
}

/** Reads the shares of one list that are not to be read alone. */
async function readRanges(reader: DayReader, name: ListName, shares: readonly Share[], skipped: ReadonlySet<string>) {
  const { ask, source, day } = reader;
  const pending = ranges(shares, skipped);
  for (let range = pending.pop(); range !== undefined; range = pending.pop()) {
    const inRange = range;
    const page = await ask(listSql(source, name, day, range, ROW_LIMIT));
    if (page === undefined) {
      for (const share of shares) if (contains(inRange, share.id)) leaveOut(reader, share);
      continue;
    }
    if (page.length < ROW_LIMIT) {
      take(reader, name, page);
      continue;
    }
    // Rows arrived since the count: cut the range by the academies known in it.
    const known = new Set(shares.map((share) => share.id));
    for (const row of page) {
      if (typeof row.index1 === "string" && SAFE_TENANT_ID.test(row.index1)) known.add(row.index1);
    }
    const ids = [...known].filter((id) => contains(inRange, id)).sort();
    if (ids.length > 1) {
      const middle = ids[Math.ceil(ids.length / 2) - 1]!;
      pending.push({ ...range, upTo: middle, below: undefined }, { ...range, after: middle });
      continue;
    }
    const share = shares.find((candidate) => candidate.id === ids[0]);
    if (share === undefined) throw new Error("A full answer could not be split");
    // It alone outgrew the count: it joins those read alone.
    reader.alone.push(share);
    pending.push({ ...range, upTo: undefined, below: share.id }, { ...range, after: share.id });
  }
}

/** Reads the top rows of each share that is read alone, as far as the day goes. */
async function readAlone(reader: DayReader): Promise<void> {
  const { ask, source, day, sink } = reader;
  let left = ALONE_PER_DAY;
  for (const share of reader.alone) {
    const { list, id, views } = share;
    const top = left === 0 ? undefined : await ask(listSql(source, list, day, { only: id }, ALONE_ROWS));
    if (top === undefined) {
      leaveOut(reader, share);
      continue;
    }
    left -= 1;
    // A full answer is only a part of the list.
    if (top.length === ALONE_ROWS) sink.partial(list, id, views);
    take(reader, list, top);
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
 * Hands `sink` everything a day's rows are made of, and says how many lists were left out. A refused statement throws,
 * and so do totals that do not fit the day's bounds: a part of a day's academies is never a day. A list that does not
 * fit is read in part, academy by academy.
 */
export async function readDay(env: Env, day: string, spent: Spent, sink: DaySink): Promise<{ leftOut: number }> {
  const binding = env.ANALYTICS_SQL;
  if (!binding) {
    throw new AnalyticsEngineQueryError("permanent", "The ANALYTICS_SQL binding is not configured");
  }
  const source = datasetSource(env);
  const statementLimit = spent.statements + DAY_STATEMENT_LIMIT;
  const rowLimit = spent.rows + DAY_ROW_LIMIT;
  let characters = 0;
  const ask: DayReader["ask"] = async (sql) => {
    if (spent.statements >= statementLimit || spent.rows >= rowLimit || characters >= DAY_TEXT_LIMIT) return undefined;
    spent.statements += 1;
    const { data } = await fetchAnalyticsEngine(binding, sql);
    spent.rows += data.length;
    characters += textLength(data);
    return data;
  };
  const read: Read = async (sql) => {
    const data = await ask(sql);
    if (data === undefined) throw new Error("The day is larger than one close may read");
    return data;
  };
  const reader: DayReader = { ask, source, day, sink, alone: [], leftOut: 0 };

  for (const row of await readByAcademy(read, (range) => totalsSql(source, day, range))) sink.total(row);
  // A list that fits one answer is done; of the others, every academy's share is measured before any is read.
  const long = new Map<ListName, Share[]>();
  for (const name of Object.keys(LISTS) as ListName[]) {
    const whole = await read(listSql(source, name, day, {}, ROW_LIMIT));
    if (whole.length < ROW_LIMIT) take(reader, name, whole);
    else long.set(name, await readShares(read, source, name, day));
  }

  // The top rows read alone are set aside first.
  const reserved = ALONE_PER_DAY * ALONE_ROWS;
  reader.alone = heavyShares(
    [...long.values()].flat(),
    Math.max(1, rowLimit - spent.rows - reserved),
    Math.max(1, DAY_TEXT_LIMIT - characters - reserved * PATH_CUT),
  );
  const heavy = new Set(reader.alone);
  // Ranges first: should a count fall short and the day run out, it is the heavy shares that go unread.
  for (const [name, shares] of long) {
    await readRanges(reader, name, shares, new Set(shares.filter((share) => heavy.has(share)).map((share) => share.id)));
  }
  await readAlone(reader);
  return { leftOut: reader.leftOut };
}
