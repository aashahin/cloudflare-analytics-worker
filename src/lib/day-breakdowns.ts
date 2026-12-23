// ─── Stored Day Breakdowns ───────────────────────────────────────────────────
// The lists of one academy's day, as `day_rollups.breakdowns` holds them:
// compact, versioned JSON of at most 32 KiB of UTF-8. Rows are tuples, ordered
// by count and then by key; what a list cannot hold is added up in `other`.
// Never a visitor hash.

export type PageEntry = [path: string, views: number, visitors: number];
export type ReferrerEntry = [referrer: string, source: string, medium: string, campaign: string, views: number];
export type GeoEntry = [country: string, city: string, views: number, visitors: number];
export type DeviceEntry = [type: string, views: number, visitors: number];
export type EventEntry = [name: string, total: number, visitors: number];

export interface DayLists {
  pages: PageEntry[];
  referrers: ReferrerEntry[];
  geo: GeoEntry[];
  devices: DeviceEntry[];
  events: EventEntry[];
}

/** Lists that are cut to a length; an academy has only a few devices. */
export type CutList = "pages" | "referrers" | "geo" | "events";

export interface DayBreakdowns extends DayLists {
  v: 1;
  /** Views (for `events`, occurrences) of the rows a list does not hold. */
  other: Record<CutList, number>;
  /** Lists that were not read whole: what they hold may not be their largest rows. Absent when every list was. */
  partial?: (keyof DayLists)[];
}

/** A day's lists while its rows arrive, with what has already been left out of them. */
export type DayListsSoFar = Omit<DayBreakdowns, "v">;

export const BREAKDOWN_MAX_BYTES = 32 * 1024;
export const PATH_MAX_LENGTH = 512;
const LIST_MAX: Readonly<Record<CutList, number>> = { pages: 100, referrers: 50, geo: 50, events: 50 };
const CUT_LISTS = Object.keys(LIST_MAX) as CutList[];
/** Each row's strings (`s`) and counts (`n`). The strings are its key; the first count ranks it. */
const SHAPES: Readonly<Record<keyof DayLists, string>> = {
  pages: "snn",
  referrers: "ssssn",
  geo: "ssnn",
  devices: "snn",
  events: "snn",
};

const LISTS = Object.keys(SHAPES) as (keyof DayLists)[];

type Entry = (string | number)[];

const countOf = (list: keyof DayLists, entry: Entry): number => entry[SHAPES[list].indexOf("n")] as number;

/** By count, then by key, so equal input always gives equal output. */
function ranked<T extends Entry>(list: keyof DayLists, entries: readonly T[]): T[] {
  const keys = SHAPES[list].indexOf("n");
  return [...entries].sort((a, b) => {
    const byCount = countOf(list, b) - countOf(list, a);
    if (byCount !== 0) return byCount;
    for (let index = 0; index < keys; index += 1) {
      if (a[index] !== b[index]) return a[index]! < b[index]! ? -1 : 1;
    }
    return 0;
  });
}

/** Trailing escapes that spell only the start of a UTF-8 character. */
const PARTIAL_CHARACTER =
  /(?:%[C-Fc-f][0-9A-Fa-f]|%[E-Fe-f][0-9A-Fa-f]%[89ABab][0-9A-Fa-f]|%[Ff][0-9A-Fa-f](?:%[89ABab][0-9A-Fa-f]){2})$/;

/**
 * At most 512 characters, never ending inside a surrogate pair, a percent escape
 * or the character a run of escapes spells (an Arabic letter is two).
 */
export function truncatePath(path: string): string {
  if (path.length <= PATH_MAX_LENGTH) return path;
  return path
    .slice(0, PATH_MAX_LENGTH)
    .replace(/[\uD800-\uDBFF]$/, "")
    .replace(/%[0-9A-Fa-f]?$/, "")
    .replace(PARTIAL_CHARACTER, "");
}

/** Paths that become one once cut are one row. */
function mergedPages(pages: readonly PageEntry[]): PageEntry[] {
  const byPath = new Map<string, PageEntry>();
  for (const [path, views, visitors] of pages) {
    const key = truncatePath(path);
    const entry = byPath.get(key);
    if (entry === undefined) byPath.set(key, [key, views, visitors]);
    else {
      entry[1] += views;
      entry[2] += visitors;
    }
  }
  return [...byPath.values()];
}

const noneLeftOut = (): Record<CutList, number> => ({ pages: 0, referrers: 0, geo: 0, events: 0 });

export function emptyDayLists(): DayListsSoFar {
  return { pages: [], referrers: [], geo: [], devices: [], events: [], other: noneLeftOut() };
}

/** Ranks a list, leaves in it what may be stored and adds the rest to `other`. */
function keepTop<L extends CutList>(day: DayListsSoFar, list: L): void {
  const entries: Entry[] = list === "pages" ? mergedPages(day.pages) : day[list];
  const kept = ranked(list, entries);
  for (const entry of kept.splice(LIST_MAX[list])) day.other[list] += countOf(list, entry);
  day[list] = kept as DayListsSoFar[L];
}

/**
 * Adds a row as it arrives. Its path is cut at once, and a list grown to twice what is stored is trimmed, so a day's
 * rows are never all held.
 */
export function addEntry<L extends keyof DayLists>(day: DayListsSoFar, list: L, entry: DayLists[L][number]): void {
  if (list === "pages") entry[0] = truncatePath(entry[0] as string);
  const entries: Entry[] = day[list];
  entries.push(entry);
  if (list === "devices") return;
  const cut = list as CutList;
  if (entries.length >= 2 * LIST_MAX[cut]) keepTop(day, cut);
}

const encoder = new TextEncoder();
const byteLength = (value: unknown): number => encoder.encode(JSON.stringify(value)).length;

/** The list whose last row counts least, the larger row first among equals. */
function smallestTail(document: DayBreakdowns): CutList | undefined {
  let found: { list: CutList; count: number; bytes: number } | undefined;
  for (const list of CUT_LISTS) {
    const entry = document[list].at(-1);
    if (entry === undefined) continue;
    const count = countOf(list, entry);
    const bytes = byteLength(entry);
    if (found === undefined || count < found.count || (count === found.count && bytes > found.bytes)) {
      found = { list, count, bytes };
    }
  }
  return found?.list;
}

/**
 * The stored text of a day's lists. `viewsOfCutLists` gives all the views of a
 * list that was not read whole, so `other` counts the rows that never arrived
 * as well.
 */
export function encodeDayBreakdowns(
  lists: DayLists & { other?: Record<CutList, number> },
  viewsOfCutLists: Partial<Record<keyof DayLists, number>> = {},
): string {
  const document: DayBreakdowns = {
    v: 1,
    pages: ranked("pages", mergedPages(lists.pages)),
    referrers: ranked("referrers", lists.referrers),
    geo: ranked("geo", lists.geo),
    devices: ranked("devices", lists.devices),
    events: ranked("events", lists.events),
    other: { ...noneLeftOut(), ...lists.other },
  };
  for (const list of CUT_LISTS) {
    for (const entry of document[list].splice(LIST_MAX[list])) document.other[list] += countOf(list, entry);
  }
  const partial = LISTS.filter((list) => viewsOfCutLists[list] !== undefined);
  if (partial.length > 0) document.partial = partial;
  for (const list of CUT_LISTS) {
    const views = viewsOfCutLists[list];
    if (views === undefined) continue;
    const held = document[list].reduce((total, entry) => total + countOf(list, entry), 0);
    document.other[list] = Math.max(document.other[list], views - held);
  }

  for (;;) {
    const text = JSON.stringify(document);
    let excess = encoder.encode(text).length - BREAKDOWN_MAX_BYTES;
    if (excess <= 0) return text;
    while (excess > 0) {
      const list = smallestTail(document);
      if (list === undefined) throw new Error("Day breakdowns do not fit");
      const entry = document[list].pop()!;
      document.other[list] += countOf(list, entry);
      // The row and its comma.
      excess -= byteLength(entry) + 1;
    }
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isCount = (value: unknown): boolean => Number.isSafeInteger(value) && (value as number) >= 0;

function hasKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isList(value: unknown, shape: string): boolean {
  return (
    Array.isArray(value) &&
    value.every(
      (entry) =>
        Array.isArray(entry) &&
        entry.length === shape.length &&
        entry.every((item, index) => (shape[index] === "s" ? typeof item === "string" : isCount(item))),
    )
  );
}

const isPartial = (value: unknown): boolean =>
  Array.isArray(value) &&
  value.length > 0 &&
  new Set(value).size === value.length &&
  value.every((list) => (LISTS as readonly unknown[]).includes(list));

/** Reads a stored text back, and throws on anything that is not exactly this shape. */
export function parseDayBreakdowns(text: string): DayBreakdowns {
  const value: unknown = JSON.parse(text);
  const marked = isRecord(value) && Object.hasOwn(value, "partial");
  if (
    !hasKeys(value, ["v", ...LISTS, "other", ...(marked ? ["partial"] : [])]) ||
    (marked && !isPartial(value.partial)) ||
    value.v !== 1 ||
    !LISTS.every((list) => isList(value[list], SHAPES[list])) ||
    !hasKeys(value.other, CUT_LISTS) ||
    !Object.values(value.other).every(isCount)
  ) {
    throw new Error("Not a day breakdowns document");
  }
  return value as unknown as DayBreakdowns;
}
