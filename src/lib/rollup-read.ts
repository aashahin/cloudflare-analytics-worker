// ─── A Day's Reads ───────────────────────────────────────────────────────────
// Six grouped statements over every academy of the environment, one after the
// other, straight through the binding: none of the dashboards' cache, last-good
// store or lease. Rows are handed on as they arrive, never all held.
//
// Collect is public, so anyone can make academies' lists endlessly long. A full
// answer holds the largest rows of the whole platform, so it is followed by one
// that counts each academy's rows. The academies are then read by name, those
// with the fewest rows first, and the longest alone for their top rows. Whoever
// the day's bounds do not reach keeps the rows of that first answer: a day is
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
/** The rows taken of an academy read alone: twice the longest stored list, for paths that become one when cut. */
const ALONE_ROWS = 200;
/** Rows the academies of one statement may have: below the limit, for rows that arrive between the count and the read. */
const GROUP_ROWS = 9_000;
/** Characters of quoted ids in one statement, which may hold 10 KiB. */
const GROUP_ID_TEXT = 8_500;
/** Lists a day can always read alone, whatever the groups cost. More are read while the day's bounds last. */
const ALONE_RESERVED = 100;
/** Paths are cut in the statement, past the stored length, so that the stored cut can still step back to a whole character. */
const PATH_CUT = PATH_MAX_LENGTH + 8;

// What one day may cost, whatever is in it (`limits.cpu_ms`), and what a tick may cost in statements. The totals must
// fit a day's bounds; lists give way to them.
const TICK_STATEMENT_LIMIT = 350;
const DAY_STATEMENT_LIMIT = 300;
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
  /** The rows the list counts. */
  filter: string;
}

const VISITS = "COUNT(*) AS views, COUNT(DISTINCT blob3) AS visitors";
const PAGEVIEWS = "blob11 = 'pageview'";
const EVENTS = "blob11 = 'event'";

const plain = (columns: readonly string[], counts = VISITS, filter = PAGEVIEWS): List => ({
  columns,
  select: columns.join(", "),
  group: columns.join(", "),
  counts,
  filter,
});

const LISTS: Readonly<Record<ListName, List>> = {
  pages: { ...plain(["blob2"]), select: `substring(blob2, 1, ${PATH_CUT}) AS path`, group: "path" },
  referrers: plain(
    ["blob7", "blob8", "blob9", "blob10"],
    "COUNT(*) AS views",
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

/** The academies a statement is cut to: those after `after`, or the named ones. */
interface Academies {
  after?: string;
  ids?: readonly string[];
}

const quoted = (id: string): string => `'${escapeSql(id)}'`;

function academyFilter({ after, ids }: Academies): string {
  if (ids !== undefined) return ` AND index1 IN (${ids.map(quoted).join(", ")})`;
  return after === undefined ? "" : ` AND index1 > ${quoted(after)}`;
}

const instant = (at: number): string => `${new Date(at).toISOString().slice(0, 19)}Z`;

/** The dialect rejects `toDateTime()` in a time filter, so the bounds are ISO literals. */
function within(day: string): string {
  return `timestamp >= '${instant(dayStart(day))}' AND timestamp < '${instant(dayStart(day) + DAY_MS)}'`;
}

/** `visitors` is counted over pageview and beacon rows, exactly as in the dashboard's overview. */
function totalsSql(source: string, day: string, academies: Academies): string {
  return `
    SELECT
      index1,
      countIf(blob11 = 'pageview') AS views,
      COUNT(DISTINCT blob3) AS visitors,
      sumIf(double2, blob11 = 'beacon') AS time_sum,
      countIf(blob11 = 'beacon') AS time_count
    FROM ${source}
    WHERE (blob11 = 'pageview' OR blob11 = 'beacon') AND ${within(day)}${academyFilter(academies)}
    GROUP BY index1
    ORDER BY index1 ASC
    LIMIT ${ROW_LIMIT}
  `;
}

function listSql(source: string, name: ListName, day: string, academies: Academies, limit: number): string {
  const { select, group, counts, filter } = LISTS[name];
  return `
    SELECT index1, ${select}, ${counts}
    FROM ${source}
    WHERE ${filter} AND ${within(day)}${academyFilter(academies)}
    GROUP BY index1, ${group}
    ORDER BY views DESC
    LIMIT ${limit}
  `;
}

/** Of each academy in a list: all its views, and the distinct values of each of its columns. */
function sizesSql(source: string, name: ListName, day: string, academies: Academies): string {
  const { columns, filter } = LISTS[name];
  const keys = columns.map((column, index) => `COUNT(DISTINCT ${column}) AS keys${index}`);
  return `
    SELECT index1, COUNT(*) AS views, ${keys.join(", ")}
    FROM ${source}
    WHERE ${filter} AND ${within(day)}${academyFilter(academies)}
    GROUP BY index1
    ORDER BY index1 ASC
    LIMIT ${ROW_LIMIT}
  `;
}

/** Answers with the rows, or throws. */
type Read = (sql: string) => Promise<Row[]>;

/** A statement with one row per academy, ordered by id, read to its end. */
async function readByAcademy(read: Read, sql: (academies: Academies) => string): Promise<Row[]> {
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

/** One academy's share of a list: all of its views, and the most rows it can have. */
interface Share {
  list: ListName;
  id: string;
  views: number;
  rows: number;
}

/** The shares of a list, those with the fewest rows first. */
async function readShares(read: Read, source: string, name: ListName, day: string): Promise<Share[]> {
  const rows = await readByAcademy(read, (academies) => sizesSql(source, name, day, academies));
  const shares = rows.flatMap((row): Share[] => {
    const id = row.index1;
    if (typeof id !== "string" || !SAFE_TENANT_ID.test(id)) return [];
    const views = amount(row, "views");
    // No more rows than events, nor than the combinations of the columns' values.
    const combinations = LISTS[name].columns.reduce((total, _, index) => total * amount(row, `keys${index}`), 1);
    return [{ list: name, id, views, rows: Math.min(views, combinations) }];
  });
  return shares.sort((a, b) => a.rows - b.rows || (a.id < b.id ? -1 : 1));
}

/** Shares of one list that one statement reads whole, in the order given. */
function groupsOf(shares: readonly Share[]): Share[][] {
  const groups: Share[][] = [];
  let rows = 0;
  let text = 0;
  for (const share of shares) {
    const length = quoted(share.id).length + 2;
    if (groups.length === 0 || rows + share.rows > GROUP_ROWS || text + length > GROUP_ID_TEXT) {
      groups.push([]);
      rows = 0;
      text = 0;
    }
    groups.at(-1)!.push(share);
    rows += share.rows;
    text += length;
  }
  return groups;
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
  /** Answers with `undefined`, and asks nothing, once the day's bounds are spent, less `reserved` lists read alone. */
  ask: (sql: string, reserved?: number) => Promise<Row[] | undefined>;
  source: string;
  day: string;
  sink: DaySink;
}

function take({ sink }: DayReader, name: ListName, rows: readonly Row[]): void {
  for (const row of rows) sink.row(name, row);
}

/**
 * Reads groups whole: devices first, since there are only a few to an academy, then those that begin with the fewest
 * rows. Returns the groups it did not get to without touching what is `reserved`, or that outgrew their count.
 */
async function readGroups(reader: DayReader, groups: readonly Share[][], reserved: number): Promise<Share[][]> {
  // By its first share, the lightest: a group may well end in a heavy one.
  const order = ([share]: readonly Share[]) => (share!.list === "devices" ? 0 : share!.rows);
  const pending = [...groups].sort((a, b) => order(b) - order(a));
  const refused: Share[][] = [];
  for (let group = pending.pop(); group !== undefined; group = pending.pop()) {
    const { list } = group[0]!;
    const ids = group.map((share) => share.id);
    const rows = await reader.ask(
      listSql(reader.source, list, reader.day, { ids }, ROW_LIMIT),
      list === "devices" ? 0 : reserved,
    );
    if (rows !== undefined && rows.length < ROW_LIMIT) {
      take(reader, list, rows);
    } else if (rows === undefined || group.length === 1) {
      refused.push(group);
    } else {
      // Rows arrived since the count.
      const middle = Math.ceil(group.length / 2);
      pending.push(group.slice(middle), group.slice(0, middle));
    }
  }
  return refused;
}

/** Reads the top rows of each share, one to a statement, as far as the day goes. Returns the shares it did not get to. */
async function readAlone(reader: DayReader, shares: readonly Share[]): Promise<Share[]> {
  const { ask, source, day, sink } = reader;
  const refused: Share[] = [];
  for (const share of shares) {
    const { list, id, views } = share;
    const top = await ask(listSql(source, list, day, { ids: [id] }, ALONE_ROWS));
    if (top === undefined) {
      refused.push(share);
      continue;
    }
    if (top.length === ALONE_ROWS) sink.partial(list, id, views);
    take(reader, list, top);
  }
  return refused;
}

/** Gives each share the rows its list's first answer held of it, which are its largest. */
function takeFirstAnswers(reader: DayReader, shares: readonly Share[], firstAnswers: ReadonlyMap<ListName, Row[]>) {
  for (const [list, rows] of firstAnswers) {
    const ids = new Set<unknown>();
    for (const share of shares) {
      if (share.list !== list) continue;
      ids.add(share.id);
      reader.sink.partial(list, share.id, share.views);
    }
    take(reader, list, rows.filter((row) => ids.has(row.index1)));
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
 * Hands `sink` everything a day's rows are made of, and says how many lists hold only what a first answer had of them.
 * A refused statement throws, and so do totals that do not fit the day's bounds: a part of a day's academies is never a
 * day. A list that does not fit is read in part, academy by academy.
 */
export async function readDay(env: Env, day: string, spent: Spent, sink: DaySink): Promise<{ unread: number }> {
  const binding = env.ANALYTICS_SQL;
  if (!binding) {
    throw new AnalyticsEngineQueryError("permanent", "The ANALYTICS_SQL binding is not configured");
  }
  const source = datasetSource(env);
  const statementLimit = spent.statements + DAY_STATEMENT_LIMIT;
  const rowLimit = spent.rows + DAY_ROW_LIMIT;
  let characters = 0;
  const ask: DayReader["ask"] = async (sql, reserved = 0) => {
    // The answer itself may be a full one, which must not eat into the reserve.
    const reservedRows = reserved === 0 ? 0 : reserved * ALONE_ROWS + ROW_LIMIT;
    if (
      spent.statements >= statementLimit - reserved ||
      spent.rows >= rowLimit - reservedRows ||
      characters >= DAY_TEXT_LIMIT - reservedRows * PATH_CUT
    ) {
      return undefined;
    }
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
  const reader: DayReader = { ask, source, day, sink };

  for (const row of await readByAcademy(read, (academies) => totalsSql(source, day, academies))) sink.total(row);
  // A list that fits one answer is done; of the others, every academy's share is counted before any is read.
  const firstAnswers = new Map<ListName, Row[]>();
  const groups: Share[][] = [];
  const alone: Share[] = [];
  const names = Object.keys(LISTS) as ListName[];
  for (const name of names) {
    const first = await read(listSql(source, name, day, {}, ROW_LIMIT));
    if (first.length < ROW_LIMIT) {
      take(reader, name, first);
      continue;
    }
    firstAnswers.set(name, first);
    const shares = await readShares(read, source, name, day);
    groups.push(...groupsOf(shares.filter((share) => share.rows <= ALONE_ABOVE)));
    alone.push(...shares.filter((share) => share.rows > ALONE_ABOVE));
  }

  const refused = await readGroups(reader, groups, ALONE_RESERVED);
  // Of a refused group, only the academies whose list is longer than what is taken of it are worth a statement each.
  const isShort = (share: Share) => share.rows <= ALONE_ROWS;
  alone.push(...refused.flatMap((group) => group.filter((share) => !isShort(share))));
  // List by list, pages first, so one academy's second flooded list never comes before another's pages.
  alone.sort((a, b) => names.indexOf(a.list) - names.indexOf(b.list) || a.rows - b.rows);
  const unread = await readAlone(reader, alone);
  const short = refused.map((group) => group.filter(isShort)).filter((group) => group.length > 0);
  unread.push(...(await readGroups(reader, short, 0)).flat());
  takeFirstAnswers(reader, unread, firstAnswers);
  return { unread: unread.length };
}
