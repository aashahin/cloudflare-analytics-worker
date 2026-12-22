// ─── Analytics Engine Query Helper ───────────────────────────────────────────
// Queries the Cloudflare Analytics Engine SQL API from within the Worker.
// All queries are scoped to a single tenant via blob1 = tenant_id.
//
// Every SQL API POST is a read query. Analytics Engine is not currently billed,
// but Cloudflare publishes future read-query pricing, so overview / realtime /
// sections go through a colo Cache API (60s) plus an isolate Map L1 to keep the
// request count bounded. Pattern matches backend audit analytics SQL caching.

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

const DEFAULT_ANALYTICS_DATASET = "manhali_analytics";
const SAFE_ANALYTICS_DATASET = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * An allowlisted representation of an Analytics Engine SQL API error.
 * Never retain the response body, request headers, bearer token, or SQL text.
 */
export class AnalyticsEngineQueryError extends Error {
  readonly status: number;
  readonly rayId: string | null;
  /** How long the SQL API asked callers to wait, in seconds, when it said so. */
  readonly retryAfterSeconds: number | null;

  constructor(
    status: number,
    rayId: string | null,
    reason?: string,
    retryAfterSeconds: number | null = null,
  ) {
    super(reason ?? `Analytics Engine query failed with HTTP ${status}`);
    this.name = "AnalyticsEngineQueryError";
    this.status = status;
    this.rayId = rayId;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** Resolve the AE SQL table name. Production default is manhali_analytics. */
export function resolveAnalyticsDataset(env: Env): string {
  const raw = env.ANALYTICS_DATASET?.trim();
  if (!raw) return DEFAULT_ANALYTICS_DATASET;
  if (!SAFE_ANALYTICS_DATASET.test(raw)) {
    throw new Error(`Invalid ANALYTICS_DATASET: "${raw}"`);
  }
  return raw;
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
/** Hard ceiling per upstream call: keeps a stalled SQL API from chaining waits. */
const SQL_API_TIMEOUT_MS = 10_000;
/**
 * Concurrent callers of one query share one upstream call by lease, never by
 * awaiting the promise of the request that started it (`isolate-lease.ts`).
 * A typical query answers well inside the follower wait. A leader silent past
 * it is most likely a request that was canceled (a dashboard closed mid-load),
 * which costs the next viewer this wait, not a stranded dashboard; a live query
 * slower than it (up to `SQL_API_TIMEOUT_MS`) gets at most one more call per
 * wait. A lease outlives the longest live call (cache read, then the SQL call).
 */
const queryFlights = new IsolateLeaseCoalescer<unknown>({
  leaseTtlMs: 2 * SQL_API_TIMEOUT_MS,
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

// ─── SQL API Client ──────────────────────────────────────────────────────────

async function fetchAnalyticsEngine(
  env: Env,
  sql: string,
): Promise<AnalyticsEngineResponse> {
  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${env.ACCOUNT_ID}/analytics_engine/sql`;

  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.CF_API_TOKEN}`,
      },
      body: sql,
      signal: AbortSignal.timeout(SQL_API_TIMEOUT_MS),
    });
  } catch (error) {
    // A timeout is reported like any other upstream failure so /api/sections
    // degrades section-by-section and the API returns a classified error.
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new AnalyticsEngineQueryError(
        0,
        null,
        `Analytics Engine query timed out after ${SQL_API_TIMEOUT_MS}ms`,
      );
    }
    throw error;
  }

  if (!response.ok) {
    // Provider bodies are intentionally neither retained nor logged: an
    // upstream may echo SQL, tenant data, or credentials under an unknown key.
    try {
      await response.body?.cancel();
    } catch {
      // Error classification must not be replaced by a body-disposal failure.
    }
    throw new AnalyticsEngineQueryError(
      response.status,
      response.headers.get("cf-ray"),
      undefined,
      parseRetryAfter(response.headers.get("retry-after")),
    );
  }

  return response.json() as Promise<AnalyticsEngineResponse>;
}

/** `Retry-After` as whole seconds; the HTTP-date form and junk are ignored. */
function parseRetryAfter(header: string | null): number | null {
  const value = header?.trim() ?? "";
  return /^\d{1,6}$/.test(value) ? Number(value) : null;
}

/** How long a period figure may stand in for a refused query. */
const LAST_GOOD_SECONDS = 60 * 60;
/** The "online now" count goes out of date fast, so its stand-in is short. */
const REALTIME_LAST_GOOD_SECONDS = 5 * 60;

/**
 * One SQL read, cached for {@link QUERY_CACHE_TTL_SECONDS}. When the SQL API
 * refuses, fails or times out, the last answer it gave for the same statement
 * is served for up to `lastGoodSeconds` (and logged), so a rate-limited minute
 * does not blank a dashboard. With no recent answer the failure is thrown: it
 * is never turned into an empty result.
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
          upstream: "analytics_engine_sql_api",
          upstreamStatus: error.status,
          upstreamRayId: error.rayId,
          retryAfterSeconds: error.retryAfterSeconds,
        }),
      );
      return lastGood;
    }
  });
}

type Settled<L extends readonly (() => Promise<unknown>)[]> = {
  -readonly [K in keyof L]: PromiseSettledResult<Awaited<ReturnType<L[K]>>>;
};

/** A failure that can clear on its own: a rate limit (429), a server-side failure or a timeout (status 0). */
function isTemporary(reason: unknown): reason is AnalyticsEngineQueryError {
  return (
    reason instanceof AnalyticsEngineQueryError &&
    (reason.status === 0 || reason.status === 429 || reason.status >= 500)
  );
}

/** The pause before a second attempt, and the longest one a request may wait. */
const RETRY_DELAY_MS = 500;
const RETRY_DELAY_MAX_MS = 2_000;

/**
 * How long to wait before trying a failed query again, or null when a second
 * attempt cannot help this request: a timeout would wait as long again, other
 * 4xx answers fail the same way, and a rate limit that asks for a longer pause
 * than a request may take would only be refused again.
 */
function retryDelayMs(reason: unknown): number | null {
  if (!isTemporary(reason) || reason.status === 0) return null;
  const asked = (reason.retryAfterSeconds ?? 0) * 1_000;
  return asked > RETRY_DELAY_MAX_MS ? null : Math.max(asked, RETRY_DELAY_MS);
}

/**
 * Run independent queries together. After one pause, the queries that failed
 * transiently are re-run once, one at a time, so a cold burst costs latency and
 * never data. The first of them that is rate limited again ends the re-runs:
 * the limit is shared, so the rest would only add to it.
 */
async function settleIndependent<
  const L extends readonly (() => Promise<unknown>)[],
>(loads: L): Promise<Settled<L>> {
  const results = await Promise.allSettled(loads.map((load) => load()));
  const delays = results.map((result) =>
    result.status === "rejected" ? retryDelayMs(result.reason) : null,
  );
  const pauseMs = Math.max(0, ...delays.map((delay) => delay ?? 0));
  if (pauseMs > 0) {
    await new Promise<void>((resolve) => setTimeout(resolve, pauseMs));
    for (const [index, delay] of delays.entries()) {
      if (delay === null) continue;
      const again = (await Promise.allSettled([loads[index]!()]))[0]!;
      results[index] = again;
      if (
        again.status === "rejected" &&
        again.reason instanceof AnalyticsEngineQueryError &&
        again.reason.status === 429
      ) {
        break;
      }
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
 * Note on sampling: view/event totals are reconstructed with
 * SUM(_sample_interval), but COUNT(DISTINCT blob3) (uniqueVisitors) cannot be
 * sample-weighted, so under heavy sampling it is a lower-bound estimate and
 * should not be compared 1:1 against the scaled totals.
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
      // ClickHouse-style AE SQL: one scan for pageview totals + beacon duration.
      // Duration uses the documented sampling weight on both numerator and
      // denominator; AVG(double2) would bias rows with different intervals.
      const sql = `
    SELECT
      SUM(if(blob11 = 'pageview', _sample_interval, 0)) AS total_views,
      COUNT(DISTINCT blob3) AS unique_visitors,
      SUM(if(blob11 = 'beacon', double2 * _sample_interval, 0.0)) /
        SUM(if(blob11 = 'beacon', _sample_interval, 0)) AS avg_time_on_page
    FROM ${dataset}
    WHERE blob1 = '${escapeSql(tenantId)}'
      AND (blob11 = 'pageview' OR blob11 = 'beacon')
      AND timestamp >= NOW() - INTERVAL '${days}' DAY
  `;

      const [settled] = await settleIndependent([
        () => queryAnalyticsEngine(env, sql),
      ]);
      const overviewResult = valueOf(settled);
      const overview = overviewResult.data[0];
      const avgTime = Number(overview?.avg_time_on_page ?? 0);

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
  const dataset = resolveAnalyticsDataset(env);

  const sql = `
    SELECT
      blob2 AS page_path,
      SUM(_sample_interval) AS views,
      COUNT(DISTINCT blob3) AS unique_visitors
    FROM ${dataset}
    WHERE blob1 = '${escapeSql(tenantId)}'
      AND blob11 = 'pageview'
      AND timestamp >= NOW() - INTERVAL '${days}' DAY
    GROUP BY page_path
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
  const dataset = resolveAnalyticsDataset(env);

  const sql = `
    SELECT
      blob7 AS referrer,
      blob8 AS utm_source,
      blob9 AS utm_medium,
      blob10 AS utm_campaign,
      SUM(_sample_interval) AS views
    FROM ${dataset}
    WHERE blob1 = '${escapeSql(tenantId)}'
      AND blob11 = 'pageview'
      AND timestamp >= NOW() - INTERVAL '${days}' DAY
      AND (blob7 != '' OR blob8 != '' OR blob9 != '' OR blob10 != '')
    GROUP BY referrer, utm_source, utm_medium, utm_campaign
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
  const dataset = resolveAnalyticsDataset(env);

  const sql = `
    SELECT
      blob4 AS country,
      blob5 AS city,
      SUM(_sample_interval) AS views,
      COUNT(DISTINCT blob3) AS unique_visitors
    FROM ${dataset}
    WHERE blob1 = '${escapeSql(tenantId)}'
      AND blob11 = 'pageview'
      AND timestamp >= NOW() - INTERVAL '${days}' DAY
    GROUP BY country, city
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
  const dataset = resolveAnalyticsDataset(env);

  const sql = `
    SELECT
      blob6 AS device_type,
      SUM(_sample_interval) AS views,
      COUNT(DISTINCT blob3) AS unique_visitors
    FROM ${dataset}
    WHERE blob1 = '${escapeSql(tenantId)}'
      AND blob11 = 'pageview'
      AND timestamp >= NOW() - INTERVAL '${days}' DAY
    GROUP BY device_type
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
    FROM ${dataset}
    WHERE blob1 = '${escapeSql(tenantId)}'
      AND blob11 = 'pageview'
      AND timestamp >= NOW() - INTERVAL '30' MINUTE
  `;

    const pagesSql = `
    SELECT
      blob2 AS page_path,
      COUNT(DISTINCT blob3) AS visitors
    FROM ${dataset}
    WHERE blob1 = '${escapeSql(tenantId)}'
      AND blob11 = 'pageview'
      AND timestamp >= NOW() - INTERVAL '30' MINUTE
    GROUP BY page_path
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
  const dataset = resolveAnalyticsDataset(env);

  const sql = `
    SELECT
      blob12 AS event_name,
      SUM(_sample_interval) AS total_events,
      COUNT(DISTINCT blob3) AS unique_visitors
    FROM ${dataset}
    WHERE blob1 = '${escapeSql(tenantId)}'
      AND blob11 = 'event'
      AND timestamp >= NOW() - INTERVAL '${days}' DAY
    GROUP BY event_name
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
        upstream: "analytics_engine_sql_api",
        upstreamStatus: reason.status,
        upstreamRayId: reason.rayId,
        retryAfterSeconds: reason.retryAfterSeconds,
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

/** Escape a string for use in AE SQL. Strips control characters and escapes quotes + backslashes. */
export function escapeSql(value: string): string {
  return value
    .replace(/[\0\x08\x09\x1a\n\r]/g, "")
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "''");
}
