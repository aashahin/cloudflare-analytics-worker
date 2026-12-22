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
// read-query pricing, so overview / realtime / sections go through a colo Cache
// API (60s) plus an isolate Map L1 to keep the query count bounded. Pattern
// matches backend audit analytics SQL caching.

import type { Env } from "@/env.ts";
import type {
  AnalyticsEngineResponse,
  DeviceStat,
  EventStat,
  GeoStat,
  OverviewStats,
  PageStat,
  RealtimeStat,
  ReferrerStat,
} from "@/lib/schema.ts";
import { SAFE_TENANT_ID } from "@/lib/utils.ts";
import { IsolateLeaseCoalescer } from "@/lib/isolate-lease.ts";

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

/** Why a query failed. `temporary` and `timeout` can clear on their own; `permanent` fails the same way again. */
export type AnalyticsFailure = "temporary" | "timeout" | "permanent";

/**
 * A failed Analytics SQL query, as a classification only: the provider's message
 * may echo SQL or tenant data, so nothing of it is kept.
 */
export class AnalyticsEngineQueryError extends Error {
  readonly failure: AnalyticsFailure;

  constructor(failure: AnalyticsFailure, reason?: string) {
    super(reason ?? `Analytics Engine query failed (${failure})`);
    this.name = "AnalyticsEngineQueryError";
    this.failure = failure;
  }
}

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
// Cache API namespaces live on the zone, so the worker name is part of the
// namespace to keep these entries from ever overlapping another worker's.
const CACHE_NAMESPACE = "analytics-query-v1:manhali-analytics";
const CACHE_ORIGIN = "https://analytics-query.manhali.internal/v1/";

const queryL1 = new Map<string, { expiresAt: number; value: unknown }>();
/** Hard ceiling per query: keeps a stalled query from chaining waits. */
const SQL_TIMEOUT_MS = 10_000;
/**
 * Concurrent callers of one query share one upstream call by lease, never by
 * awaiting the promise of the request that started it (`isolate-lease.ts`).
 * A typical query answers well inside the follower wait. A leader silent past
 * it is most likely a request that was canceled (a dashboard closed mid-load),
 * which costs the next viewer this wait, not a stranded dashboard; a live query
 * slower than it (up to `SQL_TIMEOUT_MS`) gets at most one more call per
 * wait. A lease outlives the longest live call (cache read, then the query).
 */
const queryFlights = new IsolateLeaseCoalescer<unknown>({
  leaseTtlMs: 2 * SQL_TIMEOUT_MS,
  followerWaitMs: 3_000,
  maxKeys: QUERY_INFLIGHT_MAX,
});
// The opened cache, never the promise of opening it: a promise's continuations
// run in the request that created it and are dropped once that request ends,
// so a later request awaiting it could hang, and a failed open would be
// remembered for the isolate's lifetime. Requests arriving before the first
// open finishes each open it (cheap); the first handle is kept.
let cacheHandle: Cache | undefined;

function queryCacheHandle(): Promise<Cache> | undefined {
  try {
    if (typeof caches === "undefined" || typeof caches.open !== "function") {
      return undefined;
    }
    if (cacheHandle !== undefined) return Promise.resolve(cacheHandle);
    return caches.open(CACHE_NAMESPACE).then((cache) => (cacheHandle ??= cache));
  } catch {
    return undefined;
  }
}

async function hashCacheKey(material: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(material),
  );
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

function rememberL1<T>(key: string, value: T): void {
  if (queryL1.size >= QUERY_CACHE_L1_MAX) {
    const first = queryL1.keys().next().value;
    if (first) queryL1.delete(first);
  }
  queryL1.set(key, { expiresAt: Date.now() + QUERY_CACHE_TTL_MS, value });
}

async function cacheApiGet<T>(key: string): Promise<T | undefined> {
  try {
    const handle = queryCacheHandle();
    if (!handle) return undefined;
    const cache = await handle;
    const hit = await cache.match(new Request(CACHE_ORIGIN + key));
    if (hit === undefined) return undefined;
    return (await hit.json()) as T;
  } catch {
    return undefined;
  }
}

async function cacheApiPut(
  key: string,
  value: unknown,
  maxAgeSeconds: number = QUERY_CACHE_TTL_SECONDS,
): Promise<void> {
  try {
    const handle = queryCacheHandle();
    if (!handle) return;
    const cache = await handle;
    await cache.put(
      new Request(CACHE_ORIGIN + key),
      new Response(JSON.stringify(value), {
        headers: {
          "content-type": "application/json",
          "cache-control": `max-age=${maxAgeSeconds}`,
        },
      }),
    );
  } catch {
    // A cache that cannot store is a cache miss next time.
  }
}

/**
 * L1 isolate Map, then colo Cache API, then `load`. Failures in Cache API
 * degrade to "slower and billed", never to 500.
 */
async function withCachedResult<T>(
  material: string,
  load: () => Promise<T>,
  shouldStore: (value: T) => boolean = () => true,
): Promise<T> {
  const key = await hashCacheKey(material);
  const hit = queryL1.get(key);
  if (hit && hit.expiresAt > Date.now()) {
    return hit.value as T;
  }
  if (hit) queryL1.delete(key);

  // Coordination state is bounded (`maxKeys`), so attacker-controlled
  // tenant/window keys cannot grow the isolate: at saturation a caller loads
  // alone, which costs only the coalescing.
  return (await queryFlights.run(key, async (): Promise<T> => {
    const cached = await cacheApiGet<T>(key);
    if (cached !== undefined) {
      rememberL1(key, cached);
      return cached;
    }

    const value = await load();
    if (shouldStore(value)) {
      rememberL1(key, value);
      await cacheApiPut(key, value);
    }
    return value;
  })) as T;
}

/** Drop isolate L1 (Cache API entries expire via max-age). */
export function clearAnalyticsQueryCache(): void {
  queryL1.clear();
  queryFlights.clear();
  cacheHandle = undefined;
}

// ─── Analytics SQL Binding ───────────────────────────────────────────────────

/**
 * One query through the binding, with a hard ceiling: the binding takes no
 * signal, so a stalled call is raced against a timer.
 */
async function fetchAnalyticsEngine(
  env: Env,
  sql: string,
): Promise<AnalyticsEngineResponse> {
  const binding = env.ANALYTICS_SQL;
  if (!binding) {
    throw new AnalyticsEngineQueryError(
      "permanent",
      "The ANALYTICS_SQL binding is not configured",
    );
  }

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

/** How long a period figure may stand in for a refused query. */
const LAST_GOOD_SECONDS = 60 * 60;
/** The "online now" count goes out of date fast, so its stand-in is short. */
const REALTIME_LAST_GOOD_SECONDS = 5 * 60;

/**
 * One SQL read, cached for {@link QUERY_CACHE_TTL_SECONDS}. When the query
 * fails temporarily or times out, the last answer it gave for the same
 * statement is served for up to `lastGoodSeconds` (and logged), so a refused
 * minute does not blank a dashboard. With no recent answer the failure is
 * thrown: it is never turned into an empty result.
 */
async function queryAnalyticsEngine(
  env: Env,
  sql: string,
  lastGoodSeconds: number = LAST_GOOD_SECONDS,
): Promise<AnalyticsEngineResponse> {
  return withCachedResult(`sql:${sql}`, async () => {
    const lastGoodKey = `last-good-${await hashCacheKey(sql)}`;
    try {
      const fresh = await fetchAnalyticsEngine(env, sql);
      await cacheApiPut(lastGoodKey, fresh, lastGoodSeconds);
      return fresh;
    } catch (error) {
      if (!isTemporary(error)) throw error;
      const lastGood =
        await cacheApiGet<AnalyticsEngineResponse>(lastGoodKey);
      if (lastGood === undefined) throw error;
      console.warn(
        JSON.stringify({
          event: "analytics_last_good_served",
          upstream: "analytics_sql_binding",
          failure: error.failure,
        }),
      );
      return lastGood;
    }
  });
}

type Settled<L extends readonly (() => Promise<unknown>)[]> = {
  -readonly [K in keyof L]: PromiseSettledResult<Awaited<ReturnType<L[K]>>>;
};

/** A failure that can clear on its own: the last good answer may stand in for it. */
function isTemporary(reason: unknown): reason is AnalyticsEngineQueryError {
  return (
    reason instanceof AnalyticsEngineQueryError &&
    reason.failure !== "permanent"
  );
}

/** The pause before a second attempt. */
const RETRY_DELAY_MS = 500;

/**
 * Whether a second attempt can help this request: a timeout would wait as long
 * again, and a permanent failure fails the same way.
 */
function isWorthRetrying(reason: unknown): boolean {
  return (
    reason instanceof AnalyticsEngineQueryError &&
    reason.failure === "temporary"
  );
}

/**
 * Run independent queries together. After one pause, the queries that failed
 * transiently are re-run once, one at a time, so a cold burst costs latency and
 * never data. The first of them that fails that way again ends the re-runs:
 * the cause is shared, so the rest would only add to it.
 */
async function settleIndependent<
  const L extends readonly (() => Promise<unknown>)[],
>(loads: L): Promise<Settled<L>> {
  const results = await Promise.allSettled(loads.map((load) => load()));
  const retries = results.flatMap((result, index) =>
    result.status === "rejected" && isWorthRetrying(result.reason)
      ? [index]
      : [],
  );
  if (retries.length > 0) {
    await new Promise<void>((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    for (const index of retries) {
      const again = (await Promise.allSettled([loads[index]!()]))[0]!;
      results[index] = again;
      if (again.status === "rejected" && isWorthRetrying(again.reason)) break;
    }
  }
  // The array holds one result per load, in order; TS cannot see that.
  return results as unknown as Settled<L>;
}

function valueOf<T>(result: PromiseSettledResult<T>): T {
  if (result.status === "rejected") throw result.reason;
  return result.value;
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
): Promise<OverviewStats> {
  validateTenantId(tenantId);
  days = clampInt(days, 30, 1, 90);
  const dataset = resolveAnalyticsDataset(env);

  return withCachedResult(
    `overview:${dataset}:${tenantId}:${days}`,
    async () => {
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

      const [settled] = await settleIndependent([
        () => queryAnalyticsEngine(env, sql),
      ]);
      const overviewResult = valueOf(settled);
      const overview = overviewResult.data[0];
      const beacons = Number(overview?.beacons ?? 0);
      const avgTime =
        beacons > 0 ? Number(overview?.beacon_seconds ?? 0) / beacons : 0;

      return {
        totalViews: Number(overview?.total_views ?? 0),
        uniqueVisitors: Number(overview?.unique_visitors ?? 0),
        avgTimeOnPage: Number.isFinite(avgTime) ? Math.round(avgTime) : 0,
        topPages: [],
      };
    },
  );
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

  const result = await queryAnalyticsEngine(env, sql);

  return result.data.map((row) => ({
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

  const result = await queryAnalyticsEngine(env, sql);

  return result.data.map((row) => ({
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

  const result = await queryAnalyticsEngine(env, sql);

  return result.data.map((row) => ({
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

  const result = await queryAnalyticsEngine(env, sql);

  return result.data.map((row) => ({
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
): Promise<RealtimeStat> {
  validateTenantId(tenantId);
  const dataset = resolveAnalyticsDataset(env);

  return withCachedResult(`realtime:${dataset}:${tenantId}`, async () => {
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

    // Same two-query contract; the queries are independent, so they run
    // together (see settleIndependent for the overload fallback).
    const [totalSettled, pagesSettled] = await settleIndependent([
      () => queryAnalyticsEngine(env, totalSql, REALTIME_LAST_GOOD_SECONDS),
      () => queryAnalyticsEngine(env, pagesSql, REALTIME_LAST_GOOD_SECONDS),
    ]);
    const totalResult = valueOf(totalSettled);
    const pagesResult = valueOf(pagesSettled);

    return {
      currentVisitors: Number(totalResult.data[0]?.current_visitors ?? 0),
      topPages: pagesResult.data.map((row) => ({
        pagePath: String(row.page_path),
        visitors: Number(row.visitors),
      })),
    };
  });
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

  const result = await queryAnalyticsEngine(env, sql);

  return result.data.map((row) => ({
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
};

/**
 * One dashboard round-trip instead of five public HTTP calls from the
 * platform Worker. Cached 60s (isolate L1 + Cache API) so tab reloads and
 * fetcher retries do not re-bill Analytics Engine SQL.
 */
export async function getDashboardSections(
  env: Env,
  tenantId: string,
  days: number = 30,
  limit: number = 20,
): Promise<DashboardSections> {
  days = clampInt(days, 30, 1, 90);
  limit = clampInt(limit, 20, 1, 100);
  const dataset = resolveAnalyticsDataset(env);

  return withCachedResult(
    `sections:${dataset}:${tenantId}:${days}:${limit}`,
    async () => {
      // Same five-query contract as before, issued together (see
      // settleIndependent for the overload fallback).
      const [pages, referrers, geo, devices, events] = await settleIndependent([
        () => getTopPages(env, tenantId, days, limit),
        () => getTopReferrers(env, tenantId, days, limit),
        () => getGeoBreakdown(env, tenantId, days),
        () => getDeviceBreakdown(env, tenantId, days),
        () => getCustomEvents(env, tenantId, days, limit),
      ]);
      logSectionFailure("pages", pages);
      logSectionFailure("referrers", referrers);
      logSectionFailure("geo", geo);
      logSectionFailure("devices", devices);
      logSectionFailure("events", events);
      return {
        pages: pages.status === "fulfilled" ? pages.value : [],
        referrers: referrers.status === "fulfilled" ? referrers.value : [],
        geo: geo.status === "fulfilled" ? geo.value : [],
        devices: devices.status === "fulfilled" ? devices.value : [],
        events: events.status === "fulfilled" ? events.value : [],
        errors: {
          pages: pages.status === "rejected",
          referrers: referrers.status === "rejected",
          geo: geo.status === "rejected",
          devices: devices.status === "rejected",
          events: events.status === "rejected",
        },
      };
    },
    (value) => !Object.values(value.errors).some(Boolean),
  );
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
