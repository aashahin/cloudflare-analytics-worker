/**
 * MCR-R24 / MCR-003 — query SQL must use the configured Analytics Engine
 * dataset. Sandbox ingest writes to `manhali_analytics_sandbox`
 * (`wrangler.jsonc` `env.sandbox`); hardcoded `FROM manhali_analytics`
 * queries a table that is not where sandbox data lives (and may not exist
 * on account 53fb41ede04e54b276ce3fd9bfd270b6), which 500s GET /api/pages
 * and /api/realtime after AUTH_TOKEN is valid.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Env } from "../src/env.ts";
import {
  clearAnalyticsQueryCache,
  getDashboardSections,
  getOverview,
  getRealtime,
  getTopPages,
} from "../src/lib/query.ts";

const PRODUCTION_DATASET = "manhali_analytics";
const SANDBOX_DATASET = "manhali_analytics_sandbox";
const PRODUCTION_ACCOUNT_ID = "53fb41ede04e54b276ce3fd9bfd270b6";
const SANDBOX_ACCOUNT_ID = "53fb41ede04e54b276ce3fd9bfd270b6";
const PRODUCTION_ROUTE = "analytics.worker.manhali.com";
const FIRST_PARTY_COLLECT_PATTERN = "*/__manhali/analytics/collect";

const wranglerPath = join(import.meta.dir, "../wrangler.jsonc");
const querySourcePath = join(import.meta.dir, "../src/lib/query.ts");

const originalFetch = globalThis.fetch;
const originalCaches = (globalThis as { caches?: CacheStorage }).caches;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalCaches === undefined) {
    delete (globalThis as { caches?: CacheStorage }).caches;
  } else {
    (globalThis as { caches?: CacheStorage }).caches = originalCaches;
  }
  clearAnalyticsQueryCache();
});

function emptyEngineResponse(): Response {
  return new Response(
    JSON.stringify({
      data: [],
      rows: 0,
      rows_before_limit_at_least: 0,
      meta: [],
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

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

function realtimeData(sql: string): Record<string, string>[] {
  return sql.includes("AS current_visitors")
    ? [{ current_visitors: "3" }]
    : [{ page_path: "/courses", visitors: "2" }];
}

function engineResponse(data: Record<string, string>[]): Response {
  return new Response(
    JSON.stringify({
      data,
      rows: data.length,
      rows_before_limit_at_least: 0,
      meta: [],
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function captureSql(env: Env): { sql: string[]; restore: () => void } {
  const sql: string[] = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    sql.push(String(init?.body ?? ""));
    return emptyEngineResponse();
  }) as typeof fetch;
  return {
    sql,
    restore: () => {
      globalThis.fetch = originalFetch;
    },
  };
}

function createQueryEnv(dataset?: string): Env {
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
    CF_API_TOKEN: "cf-secret",
    FINGERPRINT_SECRET: "fingerprint-secret",
    ACCOUNT_ID: SANDBOX_ACCOUNT_ID,
    ENVIRONMENT: "staging",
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
  return new RegExp(`FROM\\s+${dataset}(?:\\s|$)`, "m");
}

describe("MCR-R24 / MCR-003 analytics query dataset", () => {
  it("sandbox ANALYTICS_DATASET is used in /api/pages and /api/realtime SQL", async () => {
    const env = createQueryEnv(SANDBOX_DATASET);
    const captured = captureSql(env);

    await getTopPages(env, "tenant_1", 7, 10);
    await getRealtime(env, "tenant_1");

    captured.restore();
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
    let calls = 0;

    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      calls += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      await together();
      active -= 1;
      return engineResponse(realtimeData(String(init?.body ?? "")));
    }) as typeof fetch;

    const result = await getRealtime(env, "tenant_realtime_parallel");

    expect(calls).toBe(2);
    expect(maxActive).toBe(2);
    expect(result).toEqual({
      currentVisitors: 3,
      topPages: [{ pagePath: "/courses", visitors: 2 }],
    });
  });

  it.each([429, 503])(
    "re-runs a request that failed with HTTP %d after the burst, one at a time",
    async (status) => {
      const env = createQueryEnv(SANDBOX_DATASET);
      const together = barrier(2);
      let active = 0;
      let maxActiveRetry = 0;
      let calls = 0;
      let burstSettled = false;

      globalThis.fetch = (async (
        _input: RequestInfo | URL,
        init?: RequestInit,
      ) => {
        calls += 1;
        active += 1;
        const inBurst = !burstSettled;
        if (!inBurst) maxActiveRetry = Math.max(maxActiveRetry, active);
        const sql = String(init?.body ?? "");
        // The first caller of the burst is turned away while both are in flight.
        const overloaded = inBurst && sql.includes("AS current_visitors");
        if (inBurst) await together();
        active -= 1;
        if (inBurst && active === 0) burstSettled = true;
        if (overloaded) {
          return new Response("too many concurrent analytics queries", {
            status,
            headers: { "cf-ray": "test-ray" },
          });
        }
        return engineResponse(realtimeData(sql));
      }) as typeof fetch;

      const result = await getRealtime(env, "tenant_realtime_overloaded");

      expect(calls).toBe(3);
      expect(maxActiveRetry).toBe(1);
      expect(result).toEqual({
        currentVisitors: 3,
        topPages: [{ pagePath: "/courses", visitors: 2 }],
      });
    },
  );

  it("does not retry a failure that cannot clear on its own", async () => {
    const env = createQueryEnv(SANDBOX_DATASET);
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response("bad query", { status: 400 });
    }) as typeof fetch;

    await expect(getRealtime(env, "tenant_realtime_broken")).rejects.toThrow(
      "HTTP 400",
    );
    expect(calls).toBe(2);
  });

  it("production default stays manhali_analytics when ANALYTICS_DATASET is unset", async () => {
    const env = createQueryEnv();
    const captured = captureSql(env);

    await getTopPages(env, "tenant_1", 7, 10);

    captured.restore();
    expect(captured.sql.length).toBeGreaterThan(0);
    for (const sql of captured.sql) {
      expect(sql).toMatch(fromClause(PRODUCTION_DATASET));
      expect(sql).not.toMatch(fromClause(SANDBOX_DATASET));
    }
  });

  it("wrangler sandbox vars point SQL at the sandbox ingest dataset; production is unchanged", () => {
    const config = readFileSync(wranglerPath, "utf8");
    const envIdx = config.indexOf('"env": {');
    expect(envIdx).toBeGreaterThan(0);
    const production = config.slice(0, envIdx);
    const sandbox = config.slice(envIdx);

    expect(production).toContain(`"account_id": "${PRODUCTION_ACCOUNT_ID}"`);
    expect(production).toContain(`"ACCOUNT_ID": "${PRODUCTION_ACCOUNT_ID}"`);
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
      expect(production).not.toContain(`"ACCOUNT_ID": "${SANDBOX_ACCOUNT_ID}"`);
    }
    expect(production).not.toContain('"ANALYTICS_DATASET": "manhali_analytics_sandbox"');
    expect(production).not.toContain('"dataset": "manhali_analytics_sandbox"');

    expect(sandbox).toContain(`"account_id": "${SANDBOX_ACCOUNT_ID}"`);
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
    expect(source).not.toMatch(/FROM\s+manhali_analytics\s*$/m);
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

    captured.restore();
    clearAnalyticsQueryCache();
  });

  it("dashboard sections run their five independent queries together", async () => {
    const env = createQueryEnv(SANDBOX_DATASET);
    const together = barrier(5);
    let active = 0;
    let maxActive = 0;
    globalThis.fetch = (async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await together();
      active -= 1;
      return emptyEngineResponse();
    }) as typeof fetch;

    const sections = await getDashboardSections(env, "tenant_parallel", 7, 10);

    expect(maxActive).toBe(5);
    expect(Object.values(sections.errors).some(Boolean)).toBe(false);
  });

  /** Answers every section query, failing the geo one `failures` times. */
  function geoFailing(failures: number): { calls: () => number } {
    let geoCalls = 0;
    let failed = 0;
    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const sql = String(init?.body ?? "");
      if (/\bcountry\b/i.test(sql)) {
        geoCalls += 1;
        if (failed < failures) {
          failed += 1;
          return new Response("slow down", { status: 429 });
        }
      }
      return emptyEngineResponse();
    }) as typeof fetch;
    return { calls: () => geoCalls };
  }

  it("a section rejected once as overloaded is re-run and reports no error", async () => {
    const env = createQueryEnv(SANDBOX_DATASET);
    const logged: string[] = [];
    const originalError = console.error;
    console.error = (line: unknown) => logged.push(String(line));
    try {
      const geo = geoFailing(1);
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
      const geo = geoFailing(2);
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

    captured.restore();
    expect(captured.sql).toHaveLength(1);
    expect(captured.sql[0]).toMatch(/COUNT\(DISTINCT blob3\) AS unique_visitors/);
    expect(captured.sql[0]).toMatch(/avg_time_on_page/);
    expect(captured.sql[0]).toMatch(
      /SUM\(if\(blob11 = 'beacon', double2 \* _sample_interval, 0\.0\)\)\s*\/\s*SUM\(if\(blob11 = 'beacon', _sample_interval, 0\)\)/,
    );
    expect(captured.sql[0]).not.toMatch(/AVG\(if\(blob11 = 'beacon'/);
    expect(captured.sql[0]).not.toMatch(/GROUP BY page_path/);
    expect(overview.topPages).toEqual([]);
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
    const sql: string[] = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      sql.push(String(init?.body ?? ""));
      markStarted();
      await gate;
      return emptyEngineResponse();
    }) as typeof fetch;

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

    captured.restore();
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

    captured.restore();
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

    captured.restore();
    // The failed open is retried by the next cache operation, so the second
    // overview is served from the Cache API instead of the SQL API.
    expect(captured.sql).toHaveLength(1);
  });
});
