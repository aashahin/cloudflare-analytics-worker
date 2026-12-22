/**
 * MCR-R24 / MCR-003 — query SQL must use this environment's Analytics Engine
 * dataset. Sandbox ingest writes to `manhali_analytics_sandbox`
 * (`wrangler.jsonc` `env.sandbox`), and the SQL binding can read every dataset
 * in the account both environments share, so a statement may name only the
 * dataset of its `ENVIRONMENT`.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Env } from "../src/env.ts";
import {
  clearAnalyticsQueryCache,
  getCustomEvents,
  getDashboardSections,
  getDeviceBreakdown,
  getGeoBreakdown,
  getOverview,
  getRealtime,
  getTopPages,
  getTopReferrers,
} from "../src/lib/query.ts";
import {
  fakeAnalyticsSql,
  refusing,
  sqlFailure,
  type AnalyticsAnswer,
  type AnalyticsRow,
  type FakeAnalyticsSql,
} from "./fake-analytics-sql.ts";

const PRODUCTION_DATASET = "manhali_analytics";
const SANDBOX_DATASET = "manhali_analytics_sandbox";
const PRODUCTION_ACCOUNT_ID = "53fb41ede04e54b276ce3fd9bfd270b6";
const SANDBOX_ACCOUNT_ID = "53fb41ede04e54b276ce3fd9bfd270b6";
const PRODUCTION_ROUTE = "analytics.worker.manhali.com";
const FIRST_PARTY_COLLECT_PATTERN = "*/__manhali/analytics/collect";

const wranglerPath = join(import.meta.dir, "../wrangler.jsonc");
const querySourcePath = join(import.meta.dir, "../src/lib/query.ts");
const packagePath = join(import.meta.dir, "../package.json");

const originalCaches = (globalThis as { caches?: CacheStorage }).caches;

afterEach(() => {
  if (originalCaches === undefined) {
    delete (globalThis as { caches?: CacheStorage }).caches;
  } else {
    (globalThis as { caches?: CacheStorage }).caches = originalCaches;
  }
  clearAnalyticsQueryCache();
});

/**
 * Holds each caller until `parties` have arrived, so a test sees concurrency
 * without timing. A caller that never gets company is released after a short
 * wait, which lets the test fail on its count instead of hanging.
 */
function barrier(parties: number): () => Promise<void> {
  let arrived = 0;
  let release!: () => void;
  const open = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fallback = setTimeout(release, 250);
  return async () => {
    arrived += 1;
    if (arrived >= parties) {
      clearTimeout(fallback);
      release();
    }
    await open;
  };
}

function realtimeData(sql: string): AnalyticsRow[] {
  return sql.includes("AS current_visitors")
    ? [{ current_visitors: "3" }]
    : [{ page_path: "/courses", visitors: "2" }];
}

/** Binds a fake ANALYTICS_SQL to `env` and returns it. */
function captureSql(env: Env, answer?: AnalyticsAnswer): FakeAnalyticsSql {
  const fake = fakeAnalyticsSql(answer);
  env.ANALYTICS_SQL = fake.binding;
  return fake;
}

function createQueryEnv(dataset?: string, environment = "staging"): Env {
  return {
    ANALYTICS: { writeDataPoint() {} },
    DOMAINS_KV: { get: async () => null } as KVNamespace,
    COLLECT_RATE_LIMIT: {
      async limit() {
        return { success: true };
      },
    },
    SITE_COLLECT_RATE_LIMIT: {
      async limit() {
        return { success: true };
      },
    },
    QUERY_RATE_LIMIT: {
      async limit() {
        return { success: true };
      },
    },
    AUTH_TOKEN: "admin-secret",
    FINGERPRINT_SECRET: "fingerprint-secret",
    ENVIRONMENT: environment,
    ALLOW_UNREGISTERED_DOMAINS: "true",
    ...(dataset !== undefined ? { ANALYTICS_DATASET: dataset } : {}),
  };
}

function installMemoryCaches(): void {
  const buckets = new Map<string, Map<string, string>>();
  (globalThis as { caches: CacheStorage }).caches = {
    open: async (name: string) => {
      let store = buckets.get(name);
      if (!store) {
        store = new Map();
        buckets.set(name, store);
      }
      const entries = store;
      return {
        match: async (request: RequestInfo | URL) => {
          const url = request instanceof Request ? request.url : String(request);
          const body = entries.get(url);
          if (body === undefined) return undefined;
          return new Response(body, {
            headers: { "content-type": "application/json" },
          });
        },
        put: async (request: RequestInfo | URL, response: Response) => {
          const url = request instanceof Request ? request.url : String(request);
          entries.set(url, await response.clone().text());
        },
        delete: async () => false,
        keys: async () => [],
        add: async () => undefined,
        addAll: async () => undefined,
        matchAll: async () => [],
      } as Cache;
    },
    default: undefined as unknown as Cache,
    delete: async () => false,
    has: async () => false,
    keys: async () => [],
    match: async () => undefined,
  } as CacheStorage;
}

function fromClause(dataset: string): RegExp {
  return new RegExp(`FROM\\s+events\\.analyticsEngine\\."${dataset}"(?:\\s|$)`, "m");
}

/** Every read the Worker can make, for one academy. */
async function runEveryQuery(env: Env, tenantId: string): Promise<void> {
  await getOverview(env, tenantId, 7);
  await getTopPages(env, tenantId, 7, 10);
  await getTopReferrers(env, tenantId, 7, 10);
  await getGeoBreakdown(env, tenantId, 7);
  await getDeviceBreakdown(env, tenantId, 7);
  await getCustomEvents(env, tenantId, 7, 10);
  await getRealtime(env, tenantId);
}

describe("MCR-R24 / MCR-003 analytics query dataset", () => {
  it("sandbox ANALYTICS_DATASET is used in /api/pages and /api/realtime SQL", async () => {
    const env = createQueryEnv(SANDBOX_DATASET);
    const captured = captureSql(env);

    await getTopPages(env, "tenant_1", 7, 10);
    await getRealtime(env, "tenant_1");

    expect(captured.sql.length).toBeGreaterThan(0);
    for (const sql of captured.sql) {
      expect(sql).toMatch(fromClause(SANDBOX_DATASET));
      expect(sql).not.toMatch(fromClause(PRODUCTION_DATASET));
    }
  });

  it("issues the two independent realtime Analytics Engine SQL requests together", async () => {
    const env = createQueryEnv(SANDBOX_DATASET);
    const together = barrier(2);
    let active = 0;
    let maxActive = 0;
    const captured = captureSql(env, async (sql) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await together();
      active -= 1;
      return realtimeData(sql);
    });

    const result = await getRealtime(env, "tenant_realtime_parallel");

    expect(captured.sql).toHaveLength(2);
    expect(maxActive).toBe(2);
    expect(result).toEqual({
      currentVisitors: 3,
      topPages: [{ pagePath: "/courses", visitors: 2 }],
    });
  });

  it("re-runs a query that failed temporarily in the burst, one at a time", async () => {
    const env = createQueryEnv(SANDBOX_DATASET);
    const together = barrier(2);
    let active = 0;
    let maxActiveRetry = 0;
    let burstSettled = false;

    const captured = captureSql(env, async (sql) => {
      active += 1;
      const inBurst = !burstSettled;
      if (!inBurst) maxActiveRetry = Math.max(maxActiveRetry, active);
      // The first caller of the burst is turned away while both are in flight.
      const overloaded = inBurst && sql.includes("AS current_visitors");
      if (inBurst) await together();
      active -= 1;
      if (inBurst && active === 0) burstSettled = true;
      if (overloaded) throw sqlFailure(true);
      return realtimeData(sql);
    });

    const result = await getRealtime(env, "tenant_realtime_overloaded");

    expect(captured.sql).toHaveLength(3);
    expect(maxActiveRetry).toBe(1);
    expect(result).toEqual({
      currentVisitors: 3,
      topPages: [{ pagePath: "/courses", visitors: 2 }],
    });
  });

  it("does not retry a failure that cannot clear on its own", async () => {
    const env = createQueryEnv(SANDBOX_DATASET);
    const captured = captureSql(env, refusing(false));

    await expect(getRealtime(env, "tenant_realtime_broken")).rejects.toThrow(
      "permanent",
    );
    expect(captured.sql).toHaveLength(2);
  });

  it("production default stays manhali_analytics when ANALYTICS_DATASET is unset", async () => {
    const env = createQueryEnv(undefined, "production");
    const captured = captureSql(env);

    await getTopPages(env, "tenant_1", 7, 10);

    expect(captured.sql.length).toBeGreaterThan(0);
    for (const sql of captured.sql) {
      expect(sql).toMatch(fromClause(PRODUCTION_DATASET));
      expect(sql).not.toMatch(fromClause(SANDBOX_DATASET));
    }
  });

  it.each([
    ["staging", PRODUCTION_DATASET],
    ["development", PRODUCTION_DATASET],
    ["production", SANDBOX_DATASET],
    ["production", "manhali_audit_production"],
    ["production", `${PRODUCTION_DATASET}" WHERE 1 = 1 --`],
    ["qa", undefined],
    ["constructor", undefined],
  ] as const)("refuses %s reading %s before any query", async (environment, dataset) => {
    const env = createQueryEnv(dataset, environment);
    const captured = captureSql(env);

    await expect(runEveryQuery(env, "tenant_1")).rejects.toThrow();
    await expect(getDashboardSections(env, "tenant_1", 7, 10)).rejects.toThrow();
    expect(captured.sql).toHaveLength(0);
  });

  it("local development reads the sandbox dataset", async () => {
    const env = createQueryEnv(undefined, "development");
    const captured = captureSql(env);

    await getTopPages(env, "tenant_1", 7, 10);

    expect(captured.sql[0]).toMatch(fromClause(SANDBOX_DATASET));
    const { scripts } = JSON.parse(readFileSync(packagePath, "utf8"));
    expect(scripts.dev).toBe("wrangler dev --env sandbox");
  });

  it("every statement stays inside the dialect and its academy", async () => {
    const env = createQueryEnv(SANDBOX_DATASET);
    const captured = captureSql(env);

    await runEveryQuery(env, "tenant_dialect");

    expect(captured.sql).toHaveLength(8);
    for (const sql of captured.sql) {
      expect(sql).toContain("WHERE blob1 = 'tenant_dialect'");
      expect(sql).toMatch(/timestamp >= NOW\(\) - INTERVAL '\d+' (DAY|MINUTE)/);
      expect(sql).not.toContain("_sample_interval");
      expect(sql).not.toContain("toDateTime");
      // An alias of a plain column is not found by GROUP BY or ORDER BY.
      expect(sql).not.toMatch(/GROUP BY (?!blob)/);
      expect(sql).not.toMatch(/ORDER BY (?!(?:views|visitors|total_events) DESC)/);
    }
  });

  it("wrangler sandbox vars point SQL at the sandbox ingest dataset; production is unchanged", () => {
    const config = readFileSync(wranglerPath, "utf8");
    const envIdx = config.indexOf('"env": {');
    expect(envIdx).toBeGreaterThan(0);
    const production = config.slice(0, envIdx);
    const sandbox = config.slice(envIdx);

    expect(production).toContain(`"account_id": "${PRODUCTION_ACCOUNT_ID}"`);
    expect(production).toContain('"analytics": { "binding": "ANALYTICS_SQL" }');
    expect(production).toContain(`"pattern": "${PRODUCTION_ROUTE}"`);
    // The storefront's collect POST reaches this Worker straight from the visitor's edge: these path routes are more
    // specific than the zones' `*/*` routes, so the beacon skips the edge layer, the gateway and the tenant proxy.
    expect(production).toContain(
      `{ "pattern": "${FIRST_PARTY_COLLECT_PATTERN}", "zone_name": "manhali.site" }`,
    );
    expect(production).toContain(
      `{ "pattern": "${FIRST_PARTY_COLLECT_PATTERN}", "zone_name": "manhali.com" }`,
    );
    expect(production).toContain('"binding": "ANALYTICS", "dataset": "manhali_analytics"');
    expect(production).toContain('"ANALYTICS_DATASET": "manhali_analytics"');
    // e0c940b moved the sandbox onto the production account, so the account id no longer separates the two slices —
    // the dataset (asserted above and below) and the Worker name do. Keep the account-separation guard for the day
    // the sandbox returns to its own account.
    if (SANDBOX_ACCOUNT_ID !== PRODUCTION_ACCOUNT_ID) {
      expect(production).not.toContain(`"account_id": "${SANDBOX_ACCOUNT_ID}"`);
    }
    expect(production).not.toContain('"ANALYTICS_DATASET": "manhali_analytics_sandbox"');
    expect(production).not.toContain('"dataset": "manhali_analytics_sandbox"');

    expect(sandbox).toContain(`"account_id": "${SANDBOX_ACCOUNT_ID}"`);
    expect(sandbox).toContain('"analytics": { "binding": "ANALYTICS_SQL" }');
    expect(sandbox).toContain(
      `{ "pattern": "${FIRST_PARTY_COLLECT_PATTERN}", "zone_name": "manhali.dev" }`,
    );
    expect(sandbox).toContain('"binding": "ANALYTICS", "dataset": "manhali_analytics_sandbox"');
    expect(sandbox).toContain('"ANALYTICS_DATASET": "manhali_analytics_sandbox"');

    expect(production).toContain('"head_sampling_rate": 0.05');
    expect(production).toMatch(/"logs": \{[^}]*"head_sampling_rate": 0\.05/);
    expect(production).toContain('"invocation_logs": false');
    expect(production).toContain('"name": "COLLECT_RATE_LIMIT"');
    expect(production).toContain('"namespace_id": "1101"');
    expect(production).toContain('"simple": { "limit": 300, "period": 60 }');
    expect(production).toContain('"name": "SITE_COLLECT_RATE_LIMIT"');
    expect(production).toContain('"namespace_id": "1102"');
    expect(production).toContain('"name": "QUERY_RATE_LIMIT"');
    expect(production).toContain('"namespace_id": "1103"');
    expect(production).toContain('"name": "QUERY_RATE_LIMIT_ADMIN"');
    expect(production).toContain('"namespace_id": "1104"');
    // A legacy Cron Trigger is only removed when the config sets crons = [];
    // omitting the key leaves any attached trigger in place.
    expect(production).toContain('"crons": []');
    expect(sandbox).toContain('"head_sampling_rate": 0.1');
    expect(sandbox).toMatch(/"logs": \{[^}]*"head_sampling_rate": 0\.1/);
    expect(sandbox).toContain('"invocation_logs": false');
    expect(sandbox).toContain('"name": "COLLECT_RATE_LIMIT"');
    expect(sandbox).toContain('"namespace_id": "2101"');
    expect(sandbox).toContain('"name": "SITE_COLLECT_RATE_LIMIT"');
    expect(sandbox).toContain('"namespace_id": "2102"');
    expect(sandbox).toContain('"name": "QUERY_RATE_LIMIT"');
    expect(sandbox).toContain('"namespace_id": "2103"');
    expect(sandbox).toContain('"name": "QUERY_RATE_LIMIT_ADMIN"');
    expect(sandbox).toContain('"namespace_id": "2104"');
    expect(production).toContain('"limits": { "cpu_ms": 500 }');
    expect(sandbox).toContain('"limits": {}');
    expect(sandbox).not.toContain('"cpu_ms"');
  });

  it("query.ts does not hardcode FROM manhali_analytics in SQL strings", () => {
    const source = readFileSync(querySourcePath, "utf8");
    expect(source).not.toMatch(/FROM\s+(?:events\.analyticsEngine\."?)?manhali/);
    expect(source).toMatch(/ANALYTICS_DATASET/);
  });

  it("dashboard sections fan-out is one cacheable round trip per tenant window", async () => {
    clearAnalyticsQueryCache();
    const env = createQueryEnv(SANDBOX_DATASET);
    const captured = captureSql(env);

    const first = await getDashboardSections(env, "tenant_sections", 7, 10);
    expect(captured.sql).toHaveLength(5);
    expect(first.errors).toEqual({
      pages: false,
      referrers: false,
      geo: false,
      devices: false,
      events: false,
    });
    for (const sql of captured.sql) {
      expect(sql).toMatch(fromClause(SANDBOX_DATASET));
    }

    const second = await getDashboardSections(env, "tenant_sections", 7, 10);
    expect(captured.sql).toHaveLength(5);
    expect(second.errors).toEqual(first.errors);

    clearAnalyticsQueryCache();
  });

  it("dashboard sections run their five independent queries together", async () => {
    const env = createQueryEnv(SANDBOX_DATASET);
    const together = barrier(5);
    let active = 0;
    let maxActive = 0;
    captureSql(env, async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await together();
      active -= 1;
      return [];
    });

    const sections = await getDashboardSections(env, "tenant_parallel", 7, 10);

    expect(maxActive).toBe(5);
    expect(Object.values(sections.errors).some(Boolean)).toBe(false);
  });

  /** Answers every section query, failing the geo one `failures` times. */
  function geoFailing(env: Env, failures: number): { calls: () => number } {
    let geoCalls = 0;
    let failed = 0;
    captureSql(env, (sql) => {
      if (/\bcountry\b/i.test(sql)) {
        geoCalls += 1;
        if (failed < failures) {
          failed += 1;
          return Promise.reject(sqlFailure(true));
        }
      }
      return [];
    });
    return { calls: () => geoCalls };
  }

  it("a section rejected once as overloaded is re-run and reports no error", async () => {
    const env = createQueryEnv(SANDBOX_DATASET);
    const logged: string[] = [];
    const originalError = console.error;
    console.error = (line: unknown) => logged.push(String(line));
    try {
      const geo = geoFailing(env, 1);
      const sections = await getDashboardSections(env, "tenant_geo_once", 7, 10);

      expect(geo.calls()).toBe(2);
      expect(sections.errors.geo).toBe(false);
      expect(logged).toEqual([]);
    } finally {
      console.error = originalError;
    }
  });

  it("a section still rejected after its re-run reports the error and is not cached", async () => {
    const env = createQueryEnv(SANDBOX_DATASET);
    const originalError = console.error;
    const logged: string[] = [];
    console.error = (line: unknown) => logged.push(String(line));
    try {
      const geo = geoFailing(env, 2);
      const first = await getDashboardSections(env, "tenant_geo_twice", 7, 10);

      expect(geo.calls()).toBe(2);
      expect(first.errors.geo).toBe(true);
      expect(logged).toHaveLength(1);

      const second = await getDashboardSections(env, "tenant_geo_twice", 7, 10);
      expect(second.errors.geo).toBe(false);
    } finally {
      console.error = originalError;
    }
  });

  it("getOverview is one SQL with unique visitors and avg time, not top pages", async () => {
    const env = createQueryEnv(SANDBOX_DATASET);
    const captured = captureSql(env);

    const overview = await getOverview(env, "tenant_overview", 30);

    expect(captured.sql).toHaveLength(1);
    expect(captured.sql[0]).toMatch(/COUNT\(DISTINCT blob3\) AS unique_visitors/);
    expect(captured.sql[0]).toContain("countIf(blob11 = 'pageview') AS total_views");
    expect(captured.sql[0]).toContain("sumIf(double2, blob11 = 'beacon') AS beacon_seconds");
    expect(captured.sql[0]).toContain("countIf(blob11 = 'beacon') AS beacons");
    expect(captured.sql[0]).not.toMatch(/AVG\(/);
    expect(captured.sql[0]).not.toMatch(/GROUP BY page_path/);
    expect(overview.topPages).toEqual([]);
  });

  it("reports the weighted mean time on page, and zero with no beacon", async () => {
    const env = createQueryEnv(SANDBOX_DATASET);
    captureSql(env, (sql) =>
      sql.includes("'tenant_timed'")
        ? [{ total_views: "4", unique_visitors: "2", beacon_seconds: "90", beacons: "4" }]
        : [{ total_views: "4", unique_visitors: "2", beacon_seconds: "0", beacons: "0" }],
    );

    expect(await getOverview(env, "tenant_timed", 30)).toEqual({
      totalViews: 4,
      uniqueVisitors: 2,
      avgTimeOnPage: 23,
      topPages: [],
    });
    expect((await getOverview(env, "tenant_untimed", 30)).avgTimeOnPage).toBe(0);
  });

  it("coalesces concurrent cold queries for the same tenant window", async () => {
    const env = createQueryEnv(SANDBOX_DATASET);
    let release!: () => void;
    let markStarted!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const { sql } = captureSql(env, async () => {
      markStarted();
      await gate;
      return [];
    });

    const first = getOverview(env, "tenant_coalesced", 7);
    const second = getOverview(env, "tenant_coalesced", 7);
    await started;
    try {
      expect(sql).toHaveLength(1);
    } finally {
      release();
    }
    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
    expect(sql).toHaveLength(1);
  });

  it("Cache API serves a second overview after isolate L1 is cleared", async () => {
    installMemoryCaches();
    const env = createQueryEnv(SANDBOX_DATASET);
    const captured = captureSql(env);

    const first = await getOverview(env, "tenant_cache", 7);
    expect(captured.sql).toHaveLength(1);
    expect(first.uniqueVisitors).toBe(0);

    clearAnalyticsQueryCache();
    const second = await getOverview(env, "tenant_cache", 7);
    expect(captured.sql).toHaveLength(1);
    expect(second).toEqual(first);
  });

  it("Cache API serves a second realtime and sections after isolate L1 is cleared", async () => {
    installMemoryCaches();
    const env = createQueryEnv(SANDBOX_DATASET);
    const captured = captureSql(env);

    await getRealtime(env, "tenant_rt");
    await getDashboardSections(env, "tenant_sec", 7, 10);
    const billed = captured.sql.length;
    expect(billed).toBe(2 + 5);

    clearAnalyticsQueryCache();
    await getRealtime(env, "tenant_rt");
    await getDashboardSections(env, "tenant_sec", 7, 10);
    expect(captured.sql).toHaveLength(billed);
  });

  it("recovers Cache API access after a failed caches.open", async () => {
    // A rejected caches.open() promise must not be memoized for the isolate's
    // lifetime, or one transient failure would silently disable colo caching.
    const entries = new Map<string, string>();
    let cacheOpenFailsOnce = true;
    (globalThis as { caches: Partial<CacheStorage> }).caches = {
      open: async () => {
        if (cacheOpenFailsOnce) {
          cacheOpenFailsOnce = false;
          throw new Error("cache unavailable");
        }
        return {
          match: async (request: RequestInfo | URL) => {
            const url =
              request instanceof Request ? request.url : String(request);
            const body = entries.get(url);
            return body === undefined
              ? undefined
              : new Response(body, {
                  headers: { "content-type": "application/json" },
                });
          },
          put: async (request: RequestInfo | URL, response: Response) => {
            const url =
              request instanceof Request ? request.url : String(request);
            entries.set(url, await response.clone().text());
          },
        } as unknown as Cache;
      },
    } as unknown as CacheStorage;

    const env = createQueryEnv(SANDBOX_DATASET);
    const captured = captureSql(env);

    await getOverview(env, "tenant_cache_retry", 7);
    clearAnalyticsQueryCache();
    await getOverview(env, "tenant_cache_retry", 7);

    // The failed open is retried by the next cache operation, so the second
    // overview is served from the Cache API instead of a query.
    expect(captured.sql).toHaveLength(1);
  });
});
