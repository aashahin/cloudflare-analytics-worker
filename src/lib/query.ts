// ─── Analytics Engine Query Helper ───────────────────────────────────────────
// Reads Analytics Engine through the Analytics SQL binding (`ANALYTICS_SQL`).
// All queries are scoped to a single tenant via blob1 = tenant_id, written into
// the statement as a literal: the caches key on the statement text, so bound
// `params` would give two academies the same key.
//
// Dialect: COUNT, SUM, countIf and sumIf are sample-weighted by the engine
// (there is no `_sample_interval` column), every statement needs a lower
// `timestamp` bound, and ORDER BY / GROUP BY name real columns (an alias of a
// plain column is not found).
//
// Analytics Engine is not currently billed, but Cloudflare publishes future
// read-query pricing, so each statement's answer goes through a colo Cache API
// (60s) plus an isolate Map L1 to keep the query count bounded. A refused query
// is remembered (`query-failures.ts`) and may be answered by the last good read,
// which keeps its own age and is never cached as fresh.

import type { Env } from "@/env.ts";
import type {
  AnalyticsEngineResponse,
  DeviceStat,
  EventStat,
  Freshness,
  GeoStat,
  OverviewStats,
  PageStat,
  RealtimeStat,
  ReferrerStat,
} from "@/lib/schema.ts";
import { SAFE_TENANT_ID } from "@/lib/utils.ts";
import { IsolateLeaseCoalescer } from "@/lib/isolate-lease.ts";
import { cacheGet, cachePut, forgetCacheHandle, hashCacheKey } from "@/lib/query-cache.ts";
import {
  AnalyticsEngineQueryError,
  breakerUntil,
  clearFailureMemory,
  lookupFailure,
  recordFailure,
  recordSuccess,
  retryAfterSeconds,
  signalPermanentFailure,
  type AnalyticsFailure,
} from "@/lib/query-failures.ts";

export { AnalyticsEngineQueryError, type AnalyticsFailure };

/**
 * The only dataset each environment may read. The SQL binding can read every
 * dataset in the account, sandbox shares the production account, and local runs
 * must never read production figures.
 */
const ANALYTICS_DATASETS: Readonly<Record<string, string>> = {
  production: "manhali_analytics",
  staging: "manhali_analytics_sandbox",
  development: "manhali_analytics_sandbox",
};

/**
 * The dataset of this environment. `ANALYTICS_DATASET` may only name that one:
 * anything else throws before a statement is built.
 */
export function resolveAnalyticsDataset(env: Env): string {
  const dataset = Object.hasOwn(ANALYTICS_DATASETS, env.ENVIRONMENT)
    ? ANALYTICS_DATASETS[env.ENVIRONMENT]
    : undefined;
  if (dataset === undefined) {
    throw new Error("No Analytics Engine dataset for this ENVIRONMENT");
  }
  const configured = env.ANALYTICS_DATASET?.trim();
  if (configured && configured !== dataset) {
    throw new Error("ANALYTICS_DATASET does not match this ENVIRONMENT");
  }
  return dataset;
}

/** The FROM source of a statement. */
function datasetSource(env: Env): string {
  return `events.analyticsEngine."${resolveAnalyticsDataset(env)}"`;
}

// ─── Input Validation ────────────────────────────────────────────────────────

/** Clamp a numeric value to safe bounds. Returns defaultVal if input is invalid. */
function clampInt(
  value: number,
  defaultVal: number,
  min: number,
  max: number,
): number {
  const n = Math.floor(value);
  if (!Number.isFinite(n) || n < min || n > max) return defaultVal;
  return n;
}

/** Validate that a tenantId is safe for use in AE SQL queries.
 *  Throws if the ID contains unexpected characters. */
function validateTenantId(tenantId: string): void {
  if (!tenantId || !SAFE_TENANT_ID.test(tenantId)) {
    throw new Error(`Invalid tenant ID format: "${tenantId}"`);
  }
}

// ─── Cache (isolate L1 + Workers Cache API) ──────────────────────────────────

const QUERY_CACHE_TTL_SECONDS = 60;
const QUERY_CACHE_TTL_MS = QUERY_CACHE_TTL_SECONDS * 1000;
const QUERY_CACHE_L1_MAX = 50;
const QUERY_INFLIGHT_MAX = 100;
/** How long a period figure may stand in for a refused query. */
const LAST_GOOD_SECONDS = 60 * 60;
/** The "online now" count goes out of date fast, so its stand-in is short. */
const REALTIME_LAST_GOOD_SECONDS = 5 * 60;
/** Hard ceiling per query: keeps a stalled query from chaining waits. */
const SQL_TIMEOUT_MS = 10_000;

/** A statement's answer and the moment (epoch ms) it was read. */
interface CachedAnswer {
  value: AnalyticsEngineResponse;
  asOf: number;
}

/** `stale` marks the last good answer standing in for a refused query. */
interface Reading<T> {
  value: T;
  asOf: number;
  stale: boolean;
}

/** What one load settles to: a refusal is data too, so followers share it instead of asking again. */
type Outcome =
  | ({ ok: true } & Reading<AnalyticsEngineResponse>)
  | { ok: false; failure: AnalyticsFailure; retryAfter?: number };

const queryL1 = new Map<string, CachedAnswer>();
/**
 * Concurrent callers of one query share one upstream call by lease, never by
 * awaiting the promise of the request that started it (`isolate-lease.ts`).
 * A typical query answers well inside the follower wait. A leader silent past
 * it is most likely a request that was canceled (a dashboard closed mid-load),
 * which costs the next viewer this wait, not a stranded dashboard; a live query
 * slower than it (up to `SQL_TIMEOUT_MS`) gets at most one more call per
 * wait. A lease outlives the longest live call (cache read, then the query).
 */
const queryFlights = new IsolateLeaseCoalescer<Outcome>({
  leaseTtlMs: 2 * SQL_TIMEOUT_MS,
  followerWaitMs: 3_000,
  maxKeys: QUERY_INFLIGHT_MAX,
});

function rememberL1(key: string, answer: CachedAnswer): void {
  if (queryL1.size >= QUERY_CACHE_L1_MAX) {
    const first = queryL1.keys().next().value;
    if (first) queryL1.delete(first);
  }
  queryL1.set(key, answer);
}

/** Drop the isolate's copies and failure memory (Cache API entries expire via max-age). */
export function clearAnalyticsQueryCache(): void {
  queryL1.clear();
  queryFlights.clear();
  clearFailureMemory();
  forgetCacheHandle();
}

// ─── Analytics SQL Binding ───────────────────────────────────────────────────

/**
 * One query through the binding, with a hard ceiling: the binding takes no
 * signal, so a stalled call is raced against a timer.
 */
async function fetchAnalyticsEngine(
  binding: AnalyticsSQLBinding,
  sql: string,
): Promise<AnalyticsEngineResponse> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const query = binding.query<Record<string, string | number>>({ query: sql });
    // A query that loses the race still settles later; its rejection is handled here.
    query.catch(() => undefined);
    const result = await Promise.race([
      query,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new AnalyticsEngineQueryError("timeout")),
          SQL_TIMEOUT_MS,
        );
      }),
    ]);
    // A reply without rows is a failed query, never an empty result.
    if (!Array.isArray(result?.data)) {
      throw new AnalyticsEngineQueryError("permanent");
    }
    return { data: result.data, rows: result.rows };
  } catch (error) {
    if (error instanceof AnalyticsEngineQueryError) throw error;
    const retryable = (error as { retryable?: unknown } | null)?.retryable;
    throw new AnalyticsEngineQueryError(
      retryable === true ? "temporary" : "permanent",
    );
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The answer of a refused statement: the last good read, with its own age, while
 * the failure can clear on its own; the refusal itself otherwise. Never cached.
 */
async function refused(
  key: string,
  lastGoodSeconds: number,
  failure: AnalyticsFailure,
  until: number,
): Promise<Outcome> {
  if (failure === "permanent") return { ok: false, failure };
  const lastGood = await cacheGet<CachedAnswer>(`last-good-${key}`);
  if (lastGood !== undefined && Date.now() - lastGood.asOf <= lastGoodSeconds * 1000) {
    return { ok: true, value: lastGood.value, asOf: lastGood.asOf, stale: true };
  }
  return { ok: false, failure, retryAfter: retryAfterSeconds(until) };
}

async function loadStatement(
  env: Env,
  sql: string,
  key: string,
  lastGoodSeconds: number,
): Promise<Outcome> {
  const cached = await cacheGet<CachedAnswer>(key);
  if (cached !== undefined) {
    rememberL1(key, cached);
    return { ok: true, value: cached.value, asOf: cached.asOf, stale: false };
  }

  // Checked before querying: a remembered failure or an open breaker costs no query.
  const block = await lookupFailure(key);
  const breaker = breakerUntil();
  const blocked = block !== undefined && block.until > Date.now();
  if (blocked || breaker > 0) {
    // A statement last seen broken stays broken while the breaker holds it back.
    const failure =
      block !== undefined && (blocked || block.failure === "permanent") ? block.failure : "temporary";
    return refused(key, lastGoodSeconds, failure, Math.max(block?.until ?? 0, breaker));
  }

  const binding = env.ANALYTICS_SQL;
  if (!binding) {
    signalPermanentFailure(env);
    throw new AnalyticsEngineQueryError(
      "permanent",
      "The ANALYTICS_SQL binding is not configured",
    );
  }

  try {
    const value = await fetchAnalyticsEngine(binding, sql);
    const answer: CachedAnswer = { value, asOf: Date.now() };
    rememberL1(key, answer);
    await recordSuccess(key, block);
    await cachePut(key, answer, QUERY_CACHE_TTL_SECONDS);
    await cachePut(`last-good-${key}`, answer, lastGoodSeconds);
    return { ok: true, value, asOf: answer.asOf, stale: false };
  } catch (error) {
    if (!(error instanceof AnalyticsEngineQueryError)) throw error;
    const failed = await recordFailure(env, key, error.failure, block);
    const outcome = await refused(key, lastGoodSeconds, error.failure, failed.until);
    if (outcome.ok) {
      console.warn(
        JSON.stringify({
          event: "analytics_last_good_served",
          upstream: "analytics_sql_binding",
          failure: error.failure,
        }),
      );
    }
    return outcome;
  }
}

/**
 * One SQL read: fresh for {@link QUERY_CACHE_TTL_SECONDS}, then asked again. A
 * refusal is thrown, or answered by the last good read for up to
 * `lastGoodSeconds`: it is never turned into an empty result.
 */
async function readStatement(
  env: Env,
  sql: string,
  lastGoodSeconds: number = LAST_GOOD_SECONDS,
): Promise<Reading<AnalyticsEngineResponse>> {
  const key = await hashCacheKey(`sql:${sql}`);
  const hit = queryL1.get(key);
  if (hit !== undefined) {
    if (hit.asOf + QUERY_CACHE_TTL_MS > Date.now()) {
      return { value: hit.value, asOf: hit.asOf, stale: false };
    }
    queryL1.delete(key);
  }

  // Coordination state is bounded (`maxKeys`), so attacker-controlled
  // tenant/window keys cannot grow the isolate: at saturation a caller loads
  // alone, which costs only the coalescing.
  const outcome = await queryFlights.run(key, () =>
    loadStatement(env, sql, key, lastGoodSeconds),
  );
  if (!outcome.ok) {
    throw new AnalyticsEngineQueryError(outcome.failure, undefined, outcome.retryAfter);
  }
  return { value: outcome.value, asOf: outcome.asOf, stale: outcome.stale };
}

/** One row type per statement, keeping the age of the read. */
async function readRows<T>(
  env: Env,
  sql: string,
  toStat: (row: Record<string, string | number>) => T,
): Promise<Reading<T[]>> {
  const reading = await readStatement(env, sql);
  return { ...reading, value: reading.value.data.map(toStat) };
}

/** The age of an answer is that of its oldest read; it is stale when any of them stands in. */
function freshness(readings: readonly Reading<unknown>[]): Freshness {
  return {
    asOf: new Date(Math.min(...readings.map((reading) => reading.asOf))).toISOString(),
    stale: readings.some((reading) => reading.stale),
  };
}

/** Whether a failed read can be tried again, and no sooner than how many seconds. */
function retryAdvice(reasons: readonly unknown[]): { retryable: boolean; retryAfter?: number } {
  const waits = reasons.flatMap((reason) =>
    reason instanceof AnalyticsEngineQueryError && reason.retryAfter !== undefined
      ? [reason.retryAfter]
      : [],
  );
  return waits.length === 0 ? { retryable: false } : { retryable: true, retryAfter: Math.max(...waits) };
}

/**
 * The values of two independent reads, or the failure that says most about
 * them: a permanent one, else the temporary one with the longest wait.
 */
function bothValues<A, B>(
  first: PromiseSettledResult<A>,
  second: PromiseSettledResult<B>,
): [A, B] {
  if (first.status === "fulfilled" && second.status === "fulfilled") {
    return [first.value, second.value];
  }
  const reasons = [first, second].flatMap((result) =>
    result.status === "rejected" ? [result.reason as unknown] : [],
  );
  const weight = (reason: unknown): number => {
    if (!(reason instanceof AnalyticsEngineQueryError)) return Number.MAX_SAFE_INTEGER;
    return reason.failure === "permanent" ? Number.MAX_SAFE_INTEGER - 1 : (reason.retryAfter ?? 0);
  };
  throw reasons.sort((a, b) => weight(b) - weight(a))[0];
}

// ─── Pre-built Queries ───────────────────────────────────────────────────────

/**
 * Slim dashboard overview: total views, unique visitors, avg time-on-page.
 * One AE SQL. Top pages live on /api/pages and /api/sections.
 *
 * Note on sampling: the engine weights counts and sums, but COUNT(DISTINCT
 * blob3) (uniqueVisitors) cannot be sample-weighted, so under heavy sampling it
 * is a lower-bound estimate and should not be compared 1:1 against the totals.
 */
export async function getOverview(
  env: Env,
  tenantId: string,
  days: number = 30,
): Promise<OverviewStats & Freshness> {
  validateTenantId(tenantId);
  days = clampInt(days, 30, 1, 90);

  // One scan for pageview totals and beacon duration. countIf and sumIf are
  // sample-weighted, so their quotient is the weighted mean; AVG(double2)
  // over the whole window would count pageview rows as zero seconds.
  const sql = `
    SELECT
      countIf(blob11 = 'pageview') AS total_views,
      COUNT(DISTINCT blob3) AS unique_visitors,
      sumIf(double2, blob11 = 'beacon') AS beacon_seconds,
      countIf(blob11 = 'beacon') AS beacons
    FROM ${datasetSource(env)}
    WHERE blob1 = '${escapeSql(tenantId)}'
      AND (blob11 = 'pageview' OR blob11 = 'beacon')
      AND timestamp >= NOW() - INTERVAL '${days}' DAY
  `;

  const reading = await readStatement(env, sql);
  const overview = reading.value.data[0];
  const beacons = Number(overview?.beacons ?? 0);
  const avgTime =
    beacons > 0 ? Number(overview?.beacon_seconds ?? 0) / beacons : 0;

  return {
    totalViews: Number(overview?.total_views ?? 0),
    uniqueVisitors: Number(overview?.unique_visitors ?? 0),
    avgTimeOnPage: Number.isFinite(avgTime) ? Math.round(avgTime) : 0,
    topPages: [],
    ...freshness([reading]),
  };
}

/**
 * Top pages ranked by views.
 */
export async function getTopPages(
  env: Env,
  tenantId: string,
  days: number = 30,
  limit: number = 20,
): Promise<PageStat[]> {
  return (await readTopPages(env, tenantId, days, limit)).value;
}

async function readTopPages(
  env: Env,
  tenantId: string,
  days: number,
  limit: number,
): Promise<Reading<PageStat[]>> {
  validateTenantId(tenantId);
  days = clampInt(days, 30, 1, 90);
  limit = clampInt(limit, 20, 1, 100);

  const sql = `
    SELECT
      blob2 AS page_path,
      COUNT(*) AS views,
      COUNT(DISTINCT blob3) AS unique_visitors
    FROM ${datasetSource(env)}
    WHERE blob1 = '${escapeSql(tenantId)}'
      AND blob11 = 'pageview'
      AND timestamp >= NOW() - INTERVAL '${days}' DAY
    GROUP BY blob2
    ORDER BY views DESC
    LIMIT ${limit}
  `;

  return readRows(env, sql, (row) => ({
    pagePath: String(row.page_path),
    views: Number(row.views),
    uniqueVisitors: Number(row.unique_visitors),
  }));
}

/**
 * Top traffic referrers.
 */
export async function getTopReferrers(
  env: Env,
  tenantId: string,
  days: number = 30,
  limit: number = 20,
): Promise<ReferrerStat[]> {
  return (await readTopReferrers(env, tenantId, days, limit)).value;
}

async function readTopReferrers(
  env: Env,
  tenantId: string,
  days: number,
  limit: number,
): Promise<Reading<ReferrerStat[]>> {
  validateTenantId(tenantId);
  days = clampInt(days, 30, 1, 90);
  limit = clampInt(limit, 20, 1, 100);

  const sql = `
    SELECT
      blob7 AS referrer,
      blob8 AS utm_source,
      blob9 AS utm_medium,
      blob10 AS utm_campaign,
      COUNT(*) AS views
    FROM ${datasetSource(env)}
    WHERE blob1 = '${escapeSql(tenantId)}'
      AND blob11 = 'pageview'
      AND timestamp >= NOW() - INTERVAL '${days}' DAY
      AND (blob7 != '' OR blob8 != '' OR blob9 != '' OR blob10 != '')
    GROUP BY blob7, blob8, blob9, blob10
    ORDER BY views DESC
    LIMIT ${limit}
  `;

  return readRows(env, sql, (row) => ({
    referrer: String(row.referrer),
    utmSource: String(row.utm_source),
    utmMedium: String(row.utm_medium),
    utmCampaign: String(row.utm_campaign),
    views: Number(row.views),
  }));
}

/**
 * Geographic breakdown of visitors.
 */
export async function getGeoBreakdown(
  env: Env,
  tenantId: string,
  days: number = 30,
): Promise<GeoStat[]> {
  return (await readGeoBreakdown(env, tenantId, days)).value;
}

async function readGeoBreakdown(
  env: Env,
  tenantId: string,
  days: number,
): Promise<Reading<GeoStat[]>> {
  validateTenantId(tenantId);
  days = clampInt(days, 30, 1, 90);

  const sql = `
    SELECT
      blob4 AS country,
      blob5 AS city,
      COUNT(*) AS views,
      COUNT(DISTINCT blob3) AS unique_visitors
    FROM ${datasetSource(env)}
    WHERE blob1 = '${escapeSql(tenantId)}'
      AND blob11 = 'pageview'
      AND timestamp >= NOW() - INTERVAL '${days}' DAY
    GROUP BY blob4, blob5
    ORDER BY views DESC
    LIMIT 50
  `;

  return readRows(env, sql, (row) => ({
    country: String(row.country),
    city: String(row.city),
    views: Number(row.views),
    uniqueVisitors: Number(row.unique_visitors),
  }));
}

/**
 * Device type breakdown (Desktop / Mobile / Tablet).
 */
export async function getDeviceBreakdown(
  env: Env,
  tenantId: string,
  days: number = 30,
): Promise<DeviceStat[]> {
  return (await readDeviceBreakdown(env, tenantId, days)).value;
}

async function readDeviceBreakdown(
  env: Env,
  tenantId: string,
  days: number,
): Promise<Reading<DeviceStat[]>> {
  validateTenantId(tenantId);
  days = clampInt(days, 30, 1, 90);

  const sql = `
    SELECT
      blob6 AS device_type,
      COUNT(*) AS views,
      COUNT(DISTINCT blob3) AS unique_visitors
    FROM ${datasetSource(env)}
    WHERE blob1 = '${escapeSql(tenantId)}'
      AND blob11 = 'pageview'
      AND timestamp >= NOW() - INTERVAL '${days}' DAY
    GROUP BY blob6
    ORDER BY views DESC
  `;

  return readRows(env, sql, (row) => ({
    deviceType: String(row.device_type),
    views: Number(row.views),
    uniqueVisitors: Number(row.unique_visitors),
  }));
}

/**
 * Real-time stats — visitors in the last 30 minutes.
 */
export async function getRealtime(
  env: Env,
  tenantId: string,
): Promise<RealtimeStat & Freshness> {
  validateTenantId(tenantId);

  const totalSql = `
    SELECT COUNT(DISTINCT blob3) AS current_visitors
    FROM ${datasetSource(env)}
    WHERE blob1 = '${escapeSql(tenantId)}'
      AND blob11 = 'pageview'
      AND timestamp >= NOW() - INTERVAL '30' MINUTE
  `;

  const pagesSql = `
    SELECT
      blob2 AS page_path,
      COUNT(DISTINCT blob3) AS visitors
    FROM ${datasetSource(env)}
    WHERE blob1 = '${escapeSql(tenantId)}'
      AND blob11 = 'pageview'
      AND timestamp >= NOW() - INTERVAL '30' MINUTE
    GROUP BY blob2
    ORDER BY visitors DESC
    LIMIT 10
  `;

  // The queries are independent, so they run together; both settle before either failure is raised.
  const [total, pages] = bothValues(
    ...(await Promise.allSettled([
      readStatement(env, totalSql, REALTIME_LAST_GOOD_SECONDS),
      readStatement(env, pagesSql, REALTIME_LAST_GOOD_SECONDS),
    ])),
  );

  return {
    currentVisitors: Number(total.value.data[0]?.current_visitors ?? 0),
    topPages: pages.value.data.map((row) => ({
      pagePath: String(row.page_path),
      visitors: Number(row.visitors),
    })),
    ...freshness([total, pages]),
  };
}

/**
 * Custom events breakdown.
 */
export async function getCustomEvents(
  env: Env,
  tenantId: string,
  days: number = 30,
  limit: number = 20,
): Promise<EventStat[]> {
  return (await readCustomEvents(env, tenantId, days, limit)).value;
}

async function readCustomEvents(
  env: Env,
  tenantId: string,
  days: number,
  limit: number,
): Promise<Reading<EventStat[]>> {
  validateTenantId(tenantId);
  days = clampInt(days, 30, 1, 90);
  limit = clampInt(limit, 20, 1, 100);

  const sql = `
    SELECT
      blob12 AS event_name,
      COUNT(*) AS total_events,
      COUNT(DISTINCT blob3) AS unique_visitors
    FROM ${datasetSource(env)}
    WHERE blob1 = '${escapeSql(tenantId)}'
      AND blob11 = 'event'
      AND timestamp >= NOW() - INTERVAL '${days}' DAY
    GROUP BY blob12
    ORDER BY total_events DESC
    LIMIT ${limit}
  `;

  return readRows(env, sql, (row) => ({
    eventName: String(row.event_name),
    totalEvents: Number(row.total_events),
    uniqueVisitors: Number(row.unique_visitors),
  }));
}

export type DashboardSectionErrors = {
  pages: boolean;
  referrers: boolean;
  geo: boolean;
  devices: boolean;
  events: boolean;
};

export type DashboardSections = {
  pages: PageStat[];
  referrers: ReferrerStat[];
  geo: GeoStat[];
  devices: DeviceStat[];
  events: EventStat[];
  errors: DashboardSectionErrors;
  /** Absent when no section could be read. */
  asOf?: string;
  stale: boolean;
  /** Present when a section failed: whether trying again can help, and no sooner than how many seconds. */
  retryable?: boolean;
  retryAfter?: number;
};

/**
 * One dashboard round-trip instead of five public HTTP calls from the
 * platform Worker. Each section is its own cached read, so tab reloads and
 * fetcher retries do not re-query Analytics Engine.
 */
export async function getDashboardSections(
  env: Env,
  tenantId: string,
  days: number = 30,
  limit: number = 20,
): Promise<DashboardSections> {
  // Refused here: inside the sections a bad tenant or dataset would read as five failed queries.
  validateTenantId(tenantId);
  resolveAnalyticsDataset(env);
  days = clampInt(days, 30, 1, 90);
  limit = clampInt(limit, 20, 1, 100);

  const [pages, referrers, geo, devices, events] = await Promise.allSettled([
    readTopPages(env, tenantId, days, limit),
    readTopReferrers(env, tenantId, days, limit),
    readGeoBreakdown(env, tenantId, days),
    readDeviceBreakdown(env, tenantId, days),
    readCustomEvents(env, tenantId, days, limit),
  ]);
  logSectionFailure("pages", pages);
  logSectionFailure("referrers", referrers);
  logSectionFailure("geo", geo);
  logSectionFailure("devices", devices);
  logSectionFailure("events", events);

  const settled: PromiseSettledResult<Reading<unknown>>[] = [pages, referrers, geo, devices, events];
  const readings = settled.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
  const reasons = settled.flatMap((result) => (result.status === "rejected" ? [result.reason as unknown] : []));
  return {
    pages: pages.status === "fulfilled" ? pages.value.value : [],
    referrers: referrers.status === "fulfilled" ? referrers.value.value : [],
    geo: geo.status === "fulfilled" ? geo.value.value : [],
    devices: devices.status === "fulfilled" ? devices.value.value : [],
    events: events.status === "fulfilled" ? events.value.value : [],
    errors: {
      pages: pages.status === "rejected",
      referrers: referrers.status === "rejected",
      geo: geo.status === "rejected",
      devices: devices.status === "rejected",
      events: events.status === "rejected",
    },
    ...(readings.length === 0 ? { stale: false } : freshness(readings)),
    ...(reasons.length === 0 ? {} : retryAdvice(reasons)),
  };
}

function logSectionFailure(
  section: keyof DashboardSectionErrors,
  result: PromiseSettledResult<unknown>,
): void {
  if (result.status === "fulfilled") return;
  const reason = result.reason;
  const common = {
    event: "analytics_section_query_failed",
    section,
    errorName: reason instanceof Error ? reason.name : "UnknownError",
  };
  if (reason instanceof AnalyticsEngineQueryError) {
    console.error(
      JSON.stringify({
        ...common,
        upstream: "analytics_sql_binding",
        failure: reason.failure,
      }),
    );
  } else {
    console.error(
      JSON.stringify({
        ...common,
        error:
          reason instanceof Error
            ? reason.message.slice(0, 512)
            : String(reason).slice(0, 512),
      }),
    );
  }
}

// ─── SQL Escape ──────────────────────────────────────────────────────────────

/**
 * Escape a string for a single-quoted literal. Doubling the quote is the only
 * escape the dialect is known to honour, so backslashes and control characters
 * are removed rather than escaped.
 */
export function escapeSql(value: string): string {
  return value.replace(/[\x00-\x1f\x7f\\]/g, "").replace(/'/g, "''");
}
