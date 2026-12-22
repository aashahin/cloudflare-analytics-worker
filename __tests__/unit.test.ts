// ─── Analytics Worker Unit Tests ─────────────────────────────────────────────
// Tests for pure utility functions: bot filtering, fingerprinting, SQL escaping,
// rate limiting logic, input validation, device parsing, and referrer cleaning.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import worker, {
  canonicalQueryBucket,
  QUERY_DAY_BUCKETS,
  QUERY_LIMIT_BUCKETS,
  TenantIngestEntrypoint,
} from "../src/index.ts";
import type { Env } from "../src/env.ts";
import {
  createScopedToken,
  deriveScopedTokenKey,
  timingSafeEqual,
  verifyAuth,
  verifyIngestAuth,
} from "../src/lib/auth.ts";
import { isBot } from "../src/lib/bot-filter.ts";
import { generateVisitorHash } from "../src/lib/fingerprint.ts";
import {
  clearAnalyticsQueryCache,
  escapeSql,
  getDashboardSections,
  getOverview,
  getRealtime,
} from "../src/lib/query.ts";
import {
  clearDomainCacheForTests,
  getDomainCacheSizesForTests,
  parseDomainList,
  resolveTenant,
} from "../src/lib/tenant.ts";
import { cleanReferrer, parseDeviceType } from "../src/lib/ua-parser.ts";
import { extractHostname } from "../src/lib/utils.ts";
import { getTrackerScript } from "../src/tracker/script.ts";

// ─── Bot Filter ──────────────────────────────────────────────────────────────

describe("isBot", () => {
  it("detects common search engine bots", () => {
    expect(isBot("Googlebot/2.1 (+http://www.google.com/bot.html)")).toBe(true);
    expect(isBot("Mozilla/5.0 (compatible; Bingbot/2.0)")).toBe(true);
    expect(isBot("Mozilla/5.0 (compatible; YandexBot/3.0)")).toBe(true);
    expect(isBot("DuckDuckBot/1.0")).toBe(true);
  });

  it("detects social media crawlers", () => {
    expect(isBot("facebookexternalhit/1.1")).toBe(true);
    expect(isBot("Twitterbot/1.0")).toBe(true);
    expect(isBot("LinkedInBot/1.0")).toBe(true);
    expect(isBot("WhatsApp/2.21")).toBe(true);
    expect(isBot("TelegramBot (like TwitterBot)")).toBe(true);
    expect(isBot("Discordbot/2.0")).toBe(true);
  });

  it("detects headless browsers and automation tools", () => {
    expect(isBot("HeadlessChrome/90.0")).toBe(true);
    expect(isBot("Mozilla/5.0 PhantomJS/2.1")).toBe(true);
    expect(isBot("Mozilla/5.0 Selenium/4.0")).toBe(true);
    expect(isBot("Puppeteer/10.0")).toBe(true);
    expect(isBot("Playwright/1.20")).toBe(true);
  });

  it("detects HTTP libraries", () => {
    expect(isBot("curl/7.68.0")).toBe(true);
    expect(isBot("python-requests/2.25.1")).toBe(true);
    expect(isBot("axios/0.21.1")).toBe(true);
    expect(isBot("node-fetch/1.0")).toBe(true);
    expect(isBot("Go-http-client/2.0")).toBe(true);
    expect(isBot("wget/1.21")).toBe(true);
  });

  it("detects SEO crawlers", () => {
    expect(isBot("AhrefsBot/7.0")).toBe(true);
    expect(isBot("SemrushBot/7~bl")).toBe(true);
    expect(isBot("Screaming Frog SEO Spider")).toBe(true);
  });

  it("detects AI bots", () => {
    expect(isBot("GPTBot/1.0")).toBe(true);
    expect(isBot("ClaudeBot/1.0")).toBe(true);
    expect(isBot("Amazonbot/0.1")).toBe(true);
    expect(isBot("PerplexityBot/1.0")).toBe(true);
    expect(isBot("CCBot/2.0")).toBe(true);
  });

  it("rejects empty or very short UAs", () => {
    expect(isBot("")).toBe(true);
    expect(isBot("short")).toBe(true);
    expect(isBot("ab")).toBe(true);
  });

  it("allows real browser UAs", () => {
    expect(
      isBot(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      ),
    ).toBe(false);
    expect(
      isBot(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
      ),
    ).toBe(false);
    expect(
      isBot(
        "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.6099.144 Mobile Safari/537.36",
      ),
    ).toBe(false);
    expect(
      isBot(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
      ),
    ).toBe(false);
  });
});

// ─── Fingerprint ─────────────────────────────────────────────────────────────

describe("generateVisitorHash", () => {
  const DAY = "2026-01-01";

  it("generates a 64-char hex string (SHA-256)", async () => {
    const hash = await generateVisitorHash(
      "tenant",
      "1.2.3.4",
      "Mozilla/5.0",
      DAY,
      "secret",
    );
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("produces consistent output for same inputs", async () => {
    const a = await generateVisitorHash("tenant", "1.2.3.4", "Mozilla/5.0", DAY, "secret");
    const b = await generateVisitorHash("tenant", "1.2.3.4", "Mozilla/5.0", DAY, "secret");
    expect(a).toBe(b);
  });

  it("produces different hashes for different IPs", async () => {
    const a = await generateVisitorHash("tenant", "1.2.3.4", "Mozilla/5.0", DAY, "secret");
    const b = await generateVisitorHash("tenant", "5.6.7.8", "Mozilla/5.0", DAY, "secret");
    expect(a).not.toBe(b);
  });

  it("produces different hashes for different secrets", async () => {
    const a = await generateVisitorHash("tenant", "1.2.3.4", "Mozilla/5.0", DAY, "secret1");
    const b = await generateVisitorHash("tenant", "1.2.3.4", "Mozilla/5.0", DAY, "secret2");
    expect(a).not.toBe(b);
  });

  it("is tenant-scoped: same visitor differs across tenants", async () => {
    const a = await generateVisitorHash("tenantA", "1.2.3.4", "Mozilla/5.0", DAY, "secret");
    const b = await generateVisitorHash("tenantB", "1.2.3.4", "Mozilla/5.0", DAY, "secret");
    expect(a).not.toBe(b);
  });

  it("rotates daily: same visitor differs across UTC days", async () => {
    const a = await generateVisitorHash("tenant", "1.2.3.4", "Mozilla/5.0", "2026-01-01", "secret");
    const b = await generateVisitorHash("tenant", "1.2.3.4", "Mozilla/5.0", "2026-01-02", "secret");
    expect(a).not.toBe(b);
  });
});

// ─── SQL Escaping ────────────────────────────────────────────────────────────

describe("escapeSql", () => {
  it("escapes single quotes by doubling", () => {
    expect(escapeSql("O'Reilly")).toBe("O''Reilly");
  });

  it("escapes backslashes", () => {
    expect(escapeSql("path\\to\\file")).toBe("path\\\\to\\\\file");
  });

  it("strips null bytes and control characters", () => {
    expect(escapeSql("hello\0world")).toBe("helloworld");
    expect(escapeSql("line\nnew")).toBe("linenew");
    expect(escapeSql("tab\there")).toBe("tabhere");
  });

  it("handles SQL injection attempts", () => {
    const result = escapeSql("' OR 1=1 --");
    expect(result).toBe("'' OR 1=1 --");
    // When placed in SQL: WHERE blob1 = ''' OR 1=1 --' — safe because quote is doubled
  });

  it("handles empty string", () => {
    expect(escapeSql("")).toBe("");
  });

  it("passes through safe strings unchanged", () => {
    expect(escapeSql("tenant_123")).toBe("tenant_123");
    expect(escapeSql("my-site-id")).toBe("my-site-id");
  });

  it("handles combined attack patterns", () => {
    const result = escapeSql("'; DROP TABLE manhali_analytics; --");
    expect(result).toBe("''; DROP TABLE manhali_analytics; --");
  });
});

// ─── Device Type Parser ──────────────────────────────────────────────────────

describe("parseDeviceType", () => {
  it("detects desktop browsers", () => {
    expect(
      parseDeviceType(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36",
      ),
    ).toBe("Desktop");
    expect(
      parseDeviceType(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15",
      ),
    ).toBe("Desktop");
  });

  it("detects mobile devices", () => {
    expect(
      parseDeviceType(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
      ),
    ).toBe("Mobile");
    expect(
      parseDeviceType(
        "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36",
      ),
    ).toBe("Mobile");
  });

  it("detects tablets", () => {
    expect(
      parseDeviceType(
        "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1",
      ),
    ).toBe("Tablet");
    // Android tablet (no "Mobile" in UA)
    expect(
      parseDeviceType(
        "Mozilla/5.0 (Linux; Android 13; SM-X710) AppleWebKit/537.36 Chrome/120 Safari/537.36",
      ),
    ).toBe("Tablet");
  });
});

// ─── Referrer Cleaning ───────────────────────────────────────────────────────

describe("cleanReferrer", () => {
  it("returns hostname from valid referrer", () => {
    expect(
      cleanReferrer("https://google.com/search?q=test", "example.com"),
    ).toBe("google.com");
  });

  it("filters out same-site referrers", () => {
    expect(cleanReferrer("https://example.com/page", "example.com")).toBe("");
  });

  it("returns empty for null referrer", () => {
    expect(cleanReferrer(null, "example.com")).toBe("");
  });

  it("returns empty for empty string", () => {
    expect(cleanReferrer("", "example.com")).toBe("");
  });

  it("returns empty for invalid URL", () => {
    expect(cleanReferrer("not-a-url", "example.com")).toBe("");
  });
});

// ─── URL Hostname Extraction ─────────────────────────────────────────────────

describe("extractHostname", () => {
  it("extracts hostname from URL", () => {
    expect(extractHostname("https://example.com/path")).toBe("example.com");
  });

  it("returns null for null input", () => {
    expect(extractHostname(null)).toBeNull();
  });

  it("returns null for invalid URL", () => {
    expect(extractHostname("not a url")).toBeNull();
  });

  it("extracts hostname with port", () => {
    expect(extractHostname("http://localhost:3000")).toBe("localhost");
  });
});

// ─── Domain List Parsing ─────────────────────────────────────────────────────

describe("parseDomainList", () => {
  it("parses valid domain arrays", () => {
    expect(parseDomainList(JSON.stringify(["example.com"]))).toEqual([
      "example.com",
    ]);
  });

  it("normalizes domains before caching or comparing", () => {
    expect(
      parseDomainList(JSON.stringify(["Example.COM", "www.Example.com."])),
    ).toEqual(["example.com", "www.example.com"]);
  });

  it("treats missing or malformed KV values as unregistered", () => {
    expect(parseDomainList(null)).toBeNull();
    expect(parseDomainList("not json")).toBeNull();
    expect(parseDomainList(JSON.stringify({ domain: "example.com" }))).toBeNull();
    expect(parseDomainList(JSON.stringify(["example.com", 123]))).toBeNull();
  });
});

describe("domain allowlist cache", () => {
  it("keeps positive entries isolated from bounded negative churn", async () => {
    clearDomainCacheForTests();
    const getCalls: string[] = [];
    const env = {
      ...createMockEnv([]),
      DOMAINS_KV: {
        get: async (key: string, options?: unknown) => {
          getCalls.push(key);
          expect(options).toEqual({ type: "text", cacheTtl: 60 });
          return key === "domains:known_tenant"
            ? JSON.stringify(["example.com"])
            : null;
        },
      } as unknown as KVNamespace,
    };

    await resolveTenant(
      new Request("https://analytics.example.com/api/collect", {
        headers: { Origin: "https://example.com" },
      }),
      env,
      { t: "pageview", p: "/", sid: "known_tenant" },
    );

    for (let index = 0; index < 300; index += 1) {
      await resolveTenant(
        new Request("https://analytics.example.com/api/collect", {
          headers: { Origin: "https://example.com" },
        }),
        env,
        { t: "pageview", p: "/", sid: `tenant_${index}` },
      );
    }

    await resolveTenant(
      new Request("https://analytics.example.com/api/collect", {
        headers: { Origin: "https://example.com" },
      }),
      env,
      { t: "pageview", p: "/", sid: "known_tenant" },
    );

    expect(getCalls.filter((key) => key === "domains:known_tenant")).toHaveLength(1);
    expect(getDomainCacheSizesForTests()).toEqual({
      positive: 1,
      negative: 64,
    });

    const positiveEnv = {
      ...env,
      DOMAINS_KV: {
        get: async () => JSON.stringify(["example.com"]),
      } as unknown as KVNamespace,
    };
    for (let index = 0; index < 300; index += 1) {
      await resolveTenant(
        new Request("https://analytics.example.com/api/collect", {
          headers: { Origin: "https://example.com" },
        }),
        positiveEnv,
        { t: "pageview", p: "/", sid: `positive_${index}` },
      );
    }
    expect(getDomainCacheSizesForTests()).toEqual({
      positive: 256,
      negative: 64,
    });
    clearDomainCacheForTests();
  });
});

describe("query parameter buckets", () => {
  it("collapses hostile day and limit permutations to supported cache keys", () => {
    expect(canonicalQueryBucket("1", QUERY_DAY_BUCKETS, 30)).toBe(1);
    expect(canonicalQueryBucket("2", QUERY_DAY_BUCKETS, 30)).toBe(7);
    expect(canonicalQueryBucket("8", QUERY_DAY_BUCKETS, 30)).toBe(30);
    expect(canonicalQueryBucket("31", QUERY_DAY_BUCKETS, 30)).toBe(90);
    expect(canonicalQueryBucket("999999", QUERY_DAY_BUCKETS, 30)).toBe(90);
    expect(canonicalQueryBucket("garbage", QUERY_DAY_BUCKETS, 30)).toBe(30);
    expect(canonicalQueryBucket("11", QUERY_LIMIT_BUCKETS, 20)).toBe(20);
    expect(canonicalQueryBucket("51", QUERY_LIMIT_BUCKETS, 20)).toBe(100);
  });
});

describe("authenticated query cost guard", () => {
  it("logs allowlisted Analytics Engine failure metadata without retaining the upstream body", async () => {
    const originalFetch = globalThis.fetch;
    const originalConsoleError = console.error;
    const logged: unknown[][] = [];
    globalThis.fetch = (async () =>
      new Response(
        `{"token":"secret-value","error":"${"x".repeat(800)}"}`,
        {
          status: 503,
          headers: {
            "content-type": "application/json",
            "cf-ray": "test-upstream-ray",
          },
        },
      )) as typeof fetch;
    console.error = (...args: unknown[]) => {
      logged.push(args);
    };

    try {
      const response = await worker.fetch(
        new Request(
          "https://analytics.example.com/api/realtime?tenant_id=tenant_1",
          { headers: { Authorization: "Bearer admin-secret" } },
        ),
        createMockEnv([]),
      );

      expect(response.status).toBe(500);
      expect(logged).toHaveLength(1);
      expect(logged[0]).toHaveLength(1);
      const record = JSON.parse(String(logged[0]?.[0]));
      expect(record).toMatchObject({
        event: "analytics_api_request_failed",
        path: "/api/realtime",
        errorName: "AnalyticsEngineQueryError",
        upstream: "analytics_engine_sql_api",
        upstreamStatus: 503,
        upstreamRayId: "test-upstream-ray",
      });
      expect(record).not.toHaveProperty("upstreamBody");
      expect(JSON.stringify(logged)).not.toContain("secret-value");
      expect(JSON.stringify(logged)).not.toContain("cf-secret");
    } finally {
      globalThis.fetch = originalFetch;
      console.error = originalConsoleError;
      clearAnalyticsQueryCache();
    }
  });

  it("fails closed when the query limiter is missing or throws", async () => {
    const originalFetch = globalThis.fetch;
    let sqlCalls = 0;
    globalThis.fetch = (async () => {
      sqlCalls += 1;
      return new Response(JSON.stringify({ data: [] }), {
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    try {
      const request = () =>
        new Request(
          "https://analytics.example.com/api/overview?tenant_id=tenant_1&days=30",
          { headers: { Authorization: "Bearer admin-secret" } },
        );

      for (const environment of ["production", "staging"] as const) {
        const missing = {
          ...createMockEnv([]),
          ENVIRONMENT: environment,
          QUERY_RATE_LIMIT: undefined,
        } as unknown as Env;
        const throwing = {
          ...createMockEnv([], {
            queryRateLimit: createFakeRateLimiter({ throws: true }),
          }),
          ENVIRONMENT: environment,
        };
        expect((await worker.fetch(request(), missing)).status).toBe(503);
        expect((await worker.fetch(request(), throwing)).status).toBe(503);
      }
      expect(sqlCalls).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
      clearAnalyticsQueryCache();
    }
  });

  it("returns 429 before SQL when the authenticated query quota is exhausted", async () => {
    const originalFetch = globalThis.fetch;
    let sqlCalls = 0;
    globalThis.fetch = (async () => {
      sqlCalls += 1;
      return new Response(JSON.stringify({ data: [] }));
    }) as typeof fetch;
    const limiter = createFakeRateLimiter({ success: false });
    try {
      const response = await worker.fetch(
        new Request(
          "https://analytics.example.com/api/pages?tenant_id=tenant_1&days=30",
          { headers: { Authorization: "Bearer admin-secret" } },
        ),
        createMockEnv([], { queryRateLimit: limiter }),
      );

      expect(response.status).toBe(429);
      expect(limiter.keys).toHaveLength(2);
      expect(sqlCalls).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
      clearAnalyticsQueryCache();
    }
  });

  it("collapses query permutations before Analytics Engine SQL", async () => {
    const originalFetch = globalThis.fetch;
    const sql: string[] = [];
    globalThis.fetch = (async (_input, init) => {
      sql.push(String(init?.body ?? ""));
      return new Response(JSON.stringify({ data: [] }), {
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const queryLimiter = createFakeRateLimiter();
    const env = createMockEnv([], { queryRateLimit: queryLimiter });
    const query = (search: string, token = "admin-secret") =>
      worker.fetch(
        new Request(
          `https://analytics.example.com/api/overview?tenant_id=tenant_1&${search}`,
          { headers: { Authorization: `Bearer ${token}` } },
        ),
        env,
      );
    try {
      expect((await query("days=8&attacker=a")).status).toBe(200);
      expect((await query("attacker=b&days=29", "admin-secret   ")).status).toBe(200);
      expect(sql).toHaveLength(1);
      expect(sql[0]).toContain("INTERVAL '30' DAY");
      expect(queryLimiter.keys).toHaveLength(4);
      expect(new Set(queryLimiter.keys).size).toBe(2);
    } finally {
      globalThis.fetch = originalFetch;
      clearAnalyticsQueryCache();
    }
  });
});

describe("query single-flight", () => {
  const rows = () =>
    new Response(JSON.stringify({ data: [{ total_views: 7 }] }), {
      headers: { "content-type": "application/json" },
    });

  it("concurrent callers of one query share one upstream call", async () => {
    const originalFetch = globalThis.fetch;
    let sqlCalls = 0;
    const gate = Promise.withResolvers<Response>();
    globalThis.fetch = (async () => {
      sqlCalls += 1;
      return gate.promise;
    }) as typeof fetch;
    const env = createMockEnv([]);
    try {
      clearAnalyticsQueryCache();
      const callers = [getOverview(env, "tenant_1", 30), getOverview(env, "tenant_1", 30)];
      await Bun.sleep(10);
      gate.resolve(rows());
      const answers = await Promise.all(callers);
      expect(answers.map((stats) => stats.totalViews)).toEqual([7, 7]);
      expect(sqlCalls).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
      clearAnalyticsQueryCache();
    }
  });

  it("never strands a caller behind a leader whose request was canceled: it queries itself after the bounded wait", async () => {
    const originalFetch = globalThis.fetch;
    let sqlCalls = 0;
    // The leader's request was canceled: its upstream call never settles.
    globalThis.fetch = (async () => {
      sqlCalls += 1;
      return sqlCalls === 1 ? new Promise<Response>(() => undefined) : rows();
    }) as typeof fetch;
    const env = createMockEnv([]);
    try {
      clearAnalyticsQueryCache();
      void getOverview(env, "tenant_1", 30);
      await Bun.sleep(10);
      expect(sqlCalls).toBe(1);
      // The overview and its SQL query are coalesced at two levels, and the dead
      // leader holds both: one bounded wait (3 s) each, never an open-ended one.
      const started = performance.now();
      const stats = await getOverview(env, "tenant_1", 30);
      expect(performance.now() - started).toBeLessThan(8_000);
      expect(stats.totalViews).toBe(7);
      expect(sqlCalls).toBe(2);
    } finally {
      globalThis.fetch = originalFetch;
      clearAnalyticsQueryCache();
    }
  }, 15_000);

  it("waiting callers do not inherit the leader's failure: they elect one new query", async () => {
    const originalFetch = globalThis.fetch;
    let sqlCalls = 0;
    const gate = Promise.withResolvers<Response>();
    globalThis.fetch = (async () => {
      sqlCalls += 1;
      return sqlCalls === 1 ? gate.promise : rows();
    }) as typeof fetch;
    const env = createMockEnv([]);
    try {
      clearAnalyticsQueryCache();
      const leader = getOverview(env, "tenant_1", 30);
      await Bun.sleep(10);
      const followers = [getOverview(env, "tenant_1", 30), getOverview(env, "tenant_1", 30)];
      await Bun.sleep(10);
      gate.reject(new Error("request canceled"));
      await expect(leader).rejects.toThrow();
      expect((await Promise.all(followers)).map((overview) => overview.totalViews)).toEqual([7, 7]);
      expect(sqlCalls).toBe(2);
    } finally {
      globalThis.fetch = originalFetch;
      clearAnalyticsQueryCache();
    }
  });

  it("a failed query is not kept: the next caller queries afresh", async () => {
    const originalFetch = globalThis.fetch;
    let sqlCalls = 0;
    globalThis.fetch = (async () => {
      sqlCalls += 1;
      if (sqlCalls === 1) throw new Error("upstream down");
      return rows();
    }) as typeof fetch;
    const env = createMockEnv([]);
    try {
      clearAnalyticsQueryCache();
      await expect(getOverview(env, "tenant_1", 30)).rejects.toThrow();
      expect((await getOverview(env, "tenant_1", 30)).totalViews).toBe(7);
      expect(sqlCalls).toBe(2);
    } finally {
      globalThis.fetch = originalFetch;
      clearAnalyticsQueryCache();
    }
  });
});

describe("a refused Analytics Engine query", () => {
  const answer = (views: number) =>
    new Response(JSON.stringify({ data: [{ total_views: views, current_visitors: views }] }), {
      headers: { "content-type": "application/json" },
    });
  const refused = (retryAfter?: string) =>
    new Response("", {
      status: 429,
      headers: retryAfter === undefined ? {} : { "retry-after": retryAfter },
    });
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  const originalCaches = Object.getOwnPropertyDescriptor(globalThis, "caches");
  let stored: Map<string, { body: string; maxAge: number }>;
  let warnings: string[];

  /** Lets `seconds` pass for the colo cache and drops the isolate's own copies. */
  const passTime = (seconds: number) => {
    for (const [key, entry] of stored) if (entry.maxAge <= seconds) stored.delete(key);
    clearAnalyticsQueryCache();
  };

  beforeEach(() => {
    stored = new Map();
    warnings = [];
    console.warn = (...args: unknown[]) => void warnings.push(args.join(" "));
    const cache = {
      match: async (request: Request) => {
        const hit = stored.get(request.url);
        return hit === undefined ? undefined : new Response(hit.body);
      },
      put: async (request: Request, response: Response) => {
        const maxAge = Number(/max-age=(\d+)/.exec(response.headers.get("cache-control") ?? "")?.[1]);
        stored.set(request.url, { body: await response.text(), maxAge });
      },
    };
    Object.defineProperty(globalThis, "caches", { configurable: true, value: { open: async () => cache } });
    clearAnalyticsQueryCache();
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
    if (originalCaches === undefined) Reflect.deleteProperty(globalThis, "caches");
    else Object.defineProperty(globalThis, "caches", originalCaches);
    clearAnalyticsQueryCache();
  });

  it("serves the last answer for up to an hour and says so in the log, then fails", async () => {
    const env = createMockEnv([]);
    globalThis.fetch = (async () => answer(7)) as unknown as typeof fetch;
    expect((await getOverview(env, "tenant_1", 30)).totalViews).toBe(7);

    globalThis.fetch = (async () => refused("120")) as unknown as typeof fetch;
    passTime(60);
    expect((await getOverview(env, "tenant_1", 30)).totalViews).toBe(7);
    expect(JSON.parse(warnings[0]!)).toMatchObject({
      event: "analytics_last_good_served",
      upstreamStatus: 429,
      retryAfterSeconds: 120,
    });
    // Another academy never sees it.
    await expect(getOverview(env, "tenant_2", 30)).rejects.toThrow("HTTP 429");

    passTime(60 * 60);
    await expect(getOverview(env, "tenant_1", 30)).rejects.toThrow("HTTP 429");
  });

  it("keeps the online-now count for five minutes only", async () => {
    const env = createMockEnv([]);
    globalThis.fetch = (async () => answer(3)) as unknown as typeof fetch;
    expect((await getRealtime(env, "tenant_1")).currentVisitors).toBe(3);

    globalThis.fetch = (async () => refused("120")) as unknown as typeof fetch;
    passTime(60);
    expect((await getRealtime(env, "tenant_1")).currentVisitors).toBe(3);
    passTime(5 * 60);
    await expect(getRealtime(env, "tenant_1")).rejects.toThrow("HTTP 429");
  });

  it("does not hide a rejected credential behind the last answer", async () => {
    const env = createMockEnv([]);
    globalThis.fetch = (async () => answer(7)) as unknown as typeof fetch;
    await getOverview(env, "tenant_1", 30);
    globalThis.fetch = (async () => new Response("", { status: 403 })) as unknown as typeof fetch;
    passTime(60);
    await expect(getOverview(env, "tenant_1", 30)).rejects.toThrow("HTTP 403");
  });

  it("waits the asked second once and recovers", async () => {
    let calls = 0;
    globalThis.fetch = (async () => (++calls === 1 ? refused("1") : answer(7))) as unknown as typeof fetch;
    const started = performance.now();
    expect((await getOverview(createMockEnv([]), "tenant_1", 30)).totalViews).toBe(7);
    expect(performance.now() - started).toBeGreaterThan(950);
    expect(calls).toBe(2);
  });

  it("stops re-running the sections when the limit still holds, and never retries a long wait", async () => {
    const originalError = console.error;
    console.error = () => undefined;
    try {
      let calls = 0;
      globalThis.fetch = (async () => (++calls, refused())) as unknown as typeof fetch;
      const sections = await getDashboardSections(createMockEnv([]), "tenant_1", 30, 20);
      expect(Object.values(sections.errors)).toEqual([true, true, true, true, true]);
      expect(calls).toBe(6);

      calls = 0;
      globalThis.fetch = (async () => (++calls, refused("300"))) as unknown as typeof fetch;
      await getDashboardSections(createMockEnv([]), "tenant_1", 30, 20);
      expect(calls).toBe(5);
    } finally {
      console.error = originalError;
    }
  });
});

// ─── Auth Guards ──────────────────────────────────────────────────────────────

describe("auth guards", () => {
  it("accepts both keys during rotation and rejects retired admin, ingest and scoped tokens", async () => {
    const current = { ...createMockEnv([]), AUTH_TOKEN: "new-admin-secret", INGEST_TOKEN: undefined };
    const overlap = { ...current, AUTH_TOKEN_PREVIOUS: "old-admin-secret" };
    const bearer = (token: string) => new Request("https://analytics.example.com/api/overview", {
      headers: { Authorization: `Bearer ${token}` },
    });
    for (const [secret, credential] of [
      [overlap.AUTH_TOKEN, "current"],
      [overlap.AUTH_TOKEN_PREVIOUS, "previous"],
    ] as const) {
      expect(await verifyAuth(bearer(secret), overlap)).toEqual({ authenticated: true, credential });
      expect(await verifyIngestAuth(bearer(secret), overlap)).toBe(true);
    }
    const scoped = await createScopedToken(overlap.AUTH_TOKEN_PREVIOUS, "tenant_42", 3600);
    expect(await verifyAuth(bearer(scoped), overlap)).toEqual({ authenticated: true, tenantScope: "tenant_42", credential: "scoped" });
    expect(await verifyAuth(bearer(overlap.AUTH_TOKEN_PREVIOUS), current)).toEqual({ authenticated: false });
    expect(await verifyIngestAuth(bearer(overlap.AUTH_TOKEN_PREVIOUS), current)).toBe(false);
    expect(await verifyAuth(bearer(scoped), current)).toEqual({ authenticated: false });
    expect(await verifyAuth(bearer(current.AUTH_TOKEN), current)).toEqual({ authenticated: true, credential: "current" });
    expect(await verifyIngestAuth(bearer(overlap.AUTH_TOKEN_PREVIOUS), { ...overlap, INGEST_TOKEN: "separate-ingest" })).toBe(false);
  });
  it("refuses the previous admin token on admin routes, so it cannot mint a current-signed scoped token", async () => {
    const current = { ...createMockEnv([]), AUTH_TOKEN: "new-admin-secret", INGEST_TOKEN: undefined };
    const overlap = { ...current, AUTH_TOKEN_PREVIOUS: "old-admin-secret" };
    const bearerRequest = (token: string) =>
      new Request("https://analytics.example.com/api/overview", {
        headers: { Authorization: `Bearer ${token}` },
      });
    const mint = (env: Env, token: string) =>
      worker.fetch(
        new Request("https://analytics.example.com/api/admin/token", {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ tenant_id: "tenant_42" }),
        }),
        env,
      );

    const denied = await mint(overlap, overlap.AUTH_TOKEN_PREVIOUS);
    expect(denied.status).toBe(403);
    expect(await denied.text()).not.toContain("scoped:");
    const deniedDomains = await worker.fetch(
      new Request("https://analytics.example.com/api/admin/domains?tenant_id=tenant_42", {
        headers: { Authorization: `Bearer ${overlap.AUTH_TOKEN_PREVIOUS}` },
      }),
      overlap,
    );
    expect(deniedDomains.status).toBe(403);

    const allowed = await mint(overlap, overlap.AUTH_TOKEN);
    expect(allowed.status).toBe(200);
    const minted = (await allowed.json()) as { token: string; tenant_id: string };
    expect(minted.tenant_id).toBe("tenant_42");

    // Removing the previous binding revokes the retired admin token, but the
    // token the current admin minted stays valid for its tenant.
    expect((await mint(current, overlap.AUTH_TOKEN_PREVIOUS)).status).toBe(401);
    await expect(verifyAuth(bearerRequest(minted.token), current)).resolves.toEqual({
      authenticated: true,
      tenantScope: "tenant_42",
      credential: "scoped",
    });
  });

  it("rejects blank bearer tokens before comparing secrets", async () => {
    const env = createMockEnv([]);
    const request = new Request("https://analytics.example.com/api/overview", {
      headers: { Authorization: "Bearer " },
    });

    await expect(verifyAuth(request, env)).resolves.toEqual({
      authenticated: false,
    });
    await expect(verifyIngestAuth(request, env)).resolves.toBe(false);
  });

  it("fails closed when AUTH_TOKEN is empty", async () => {
    const env = { ...createMockEnv([]), AUTH_TOKEN: "" };
    const request = new Request("https://analytics.example.com/api/overview", {
      headers: { Authorization: "Bearer admin-secret" },
    });

    await expect(verifyAuth(request, env)).resolves.toEqual({
      authenticated: false,
    });
    await expect(verifyIngestAuth(request, env)).resolves.toBe(false);
  });
});

describe("timingSafeEqual", () => {
  it("returns true for identical strings of any length", async () => {
    expect(await timingSafeEqual("", "")).toBe(true);
    expect(await timingSafeEqual("admin-secret", "admin-secret")).toBe(true);
  });

  it("returns false for different values without leaking length", async () => {
    expect(await timingSafeEqual("short", "much-longer-secret")).toBe(false);
    expect(await timingSafeEqual("admin-secret", "admin-secreT")).toBe(false);
  });
});

// ─── Scoped Tokens (HMAC) ─────────────────────────────────────────────────────

describe("scoped tokens", () => {
  function bearer(token: string): Request {
    return new Request("https://analytics.example.com/api/overview", {
      headers: { Authorization: `Bearer ${token}` },
    });
  }

  it("mints a token that verifyAuth resolves to the correct tenant scope", async () => {
    const env = createMockEnv([]);
    const token = await createScopedToken(env.AUTH_TOKEN, "tenant_42", 3600);
    await expect(verifyAuth(bearer(token), env)).resolves.toEqual({
      authenticated: true,
      tenantScope: "tenant_42",
      credential: "scoped",
    });
  });

  it("rejects an expired token", async () => {
    const env = createMockEnv([]);
    const token = await createScopedToken(env.AUTH_TOKEN, "tenant_42", -100);
    await expect(verifyAuth(bearer(token), env)).resolves.toEqual({
      authenticated: false,
    });
  });

  it("rejects a token with a tampered HMAC", async () => {
    const env = createMockEnv([]);
    const token = await createScopedToken(env.AUTH_TOKEN, "tenant_42", 3600);
    const flipped = token.slice(0, -1) + (token.endsWith("a") ? "b" : "a");
    await expect(verifyAuth(bearer(flipped), env)).resolves.toEqual({
      authenticated: false,
    });
  });

  it("rejects a token signed with a different secret", async () => {
    const env = createMockEnv([]);
    const token = await createScopedToken("some-other-secret", "tenant_42", 3600);
    await expect(verifyAuth(bearer(token), env)).resolves.toEqual({
      authenticated: false,
    });
  });

  it("round-trips a tenant ID containing colons", async () => {
    const env = createMockEnv([]);
    const token = await createScopedToken(env.AUTH_TOKEN, "org:team:1", 3600);
    await expect(verifyAuth(bearer(token), env)).resolves.toEqual({
      authenticated: true,
      tenantScope: "org:team:1",
      credential: "scoped",
    });
  });

  it("signs with a key derived from AUTH_TOKEN, not the admin bearer secret itself", async () => {
    const env = createMockEnv([]);
    const token = await createScopedToken(env.AUTH_TOKEN, "tenant_42", 3600);
    const [payload, providedHmac] = [token.slice(0, token.lastIndexOf(":")), token.slice(token.lastIndexOf(":") + 1)];
    const hmacHex = async (secret: string) => {
      const encoder = new TextEncoder();
      const key = await crypto.subtle.importKey(
        "raw",
        encoder.encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
      const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
      return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, "0")).join("");
    };

    const derivedKey = await deriveScopedTokenKey(env.AUTH_TOKEN);
    expect(derivedKey).not.toBe(env.AUTH_TOKEN);
    expect(await hmacHex(derivedKey)).toBe(providedHmac);
    // The raw bearer secret is no longer a valid signing key, so the token cannot
    // serve as an offline oracle for the admin credential.
    expect(await hmacHex(env.AUTH_TOKEN)).not.toBe(providedHmac);
    await expect(verifyAuth(bearer(`${payload}:${await hmacHex(env.AUTH_TOKEN)}`), env)).resolves.toEqual({
      authenticated: false,
    });
  });
});

// ─── Collect Endpoint ────────────────────────────────────────────────────────

describe("collect endpoint", () => {
  it("rejects malformed payloads without throwing", async () => {
    const dataPoints: AnalyticsEngineDataPoint[] = [];
    const env = createMockEnv(dataPoints);

    const response = await worker.fetch(
      new Request("https://analytics.example.com/api/collect", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://example.com",
          "User-Agent": browserUa,
        },
        body: JSON.stringify({ t: "pageview", p: 123, sid: "tenant_1" }),
      }),
      env,
    );

    expect(response.status).toBe(400);
    expect(dataPoints).toHaveLength(0);
  });

  it("rejects oversized collect bodies", async () => {
    const dataPoints: AnalyticsEngineDataPoint[] = [];
    const env = createMockEnv(dataPoints);

    const response = await worker.fetch(
      new Request("https://analytics.example.com/api/collect", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://example.com",
          "User-Agent": browserUa,
        },
        body: "x".repeat(65_537),
      }),
      env,
    );

    expect(response.status).toBe(413);
    expect(dataPoints).toHaveLength(0);
  });

  it("accepts geo overrides only after verified ingest auth", async () => {
    const dataPoints: AnalyticsEngineDataPoint[] = [];
    const env = createMockEnv(dataPoints);

    const response = await worker.fetch(
      new Request("https://analytics.example.com/api/collect", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer wrong",
          Origin: "https://example.com",
          "User-Agent": browserUa,
          "CF-Connecting-IP": "203.0.113.10",
        },
        body: JSON.stringify({
          t: "pageview",
          p: "/",
          sid: "tenant_1",
          tid: "tenant_1",
          co: "EG",
          ci: "Cairo",
        }),
      }),
      env,
    );

    expect(response.status).toBe(204);
    expect(dataPoints).toHaveLength(1);
    expect(dataPoints[0]?.indexes?.[0]).toBe("tenant_1");
    expect(dataPoints[0]?.blobs?.[3]).toBe("XX");
    expect(dataPoints[0]?.blobs?.[4]).toBe("");
  });

  function proxiedBeacon(
    url = "https://analytics-worker.internal/api/collect",
    geo: Record<string, string> = {
      "x-manhali-visitor-country": "EG",
      "x-manhali-visitor-city": encodeURIComponent("الإسكندرية"),
    },
  ): Request {
    return new Request(url, {
      method: "POST",
      headers: {
        "Content-Type": "text/plain;charset=UTF-8",
        Origin: "https://example.com",
        "User-Agent": browserUa,
        "CF-Connecting-IP": "203.0.113.10",
        ...geo,
      },
      body: JSON.stringify({ t: "pageview", p: "/", sid: "tenant_1" }),
    });
  }

  function ingestEntrypoint(env: Env): TenantIngestEntrypoint {
    return new TenantIngestEntrypoint({} as ExecutionContext, env);
  }

  it("records the forwarded visitor geo on the service-binding entrypoint", async () => {
    const dataPoints: AnalyticsEngineDataPoint[] = [];
    const response = await ingestEntrypoint(createMockEnv(dataPoints)).fetch(proxiedBeacon());

    expect(response.status).toBe(204);
    expect(dataPoints[0]?.blobs?.[3]).toBe("EG");
    expect(dataPoints[0]?.blobs?.[4]).toBe("الإسكندرية");
  });

  it("keeps the edge geo ahead of a forwarded one and ignores malformed values", async () => {
    const dataPoints: AnalyticsEngineDataPoint[] = [];
    const entrypoint = ingestEntrypoint(createMockEnv(dataPoints));
    const withEdgeGeo = proxiedBeacon();
    Object.defineProperty(withEdgeGeo, "cf", { value: { country: "SA", city: "Riyadh" } });

    await entrypoint.fetch(withEdgeGeo);
    await entrypoint.fetch(
      proxiedBeacon(undefined, {
        "x-manhali-visitor-country": "EGY",
        "x-manhali-visitor-city": "%E0%A4%A",
      }),
    );

    expect(dataPoints.map((point) => point.blobs?.slice(3, 5))).toEqual([
      ["SA", "Riyadh"],
      ["XX", ""],
    ]);
  });

  it("ignores forwarded geo headers on the public collect endpoint", async () => {
    const dataPoints: AnalyticsEngineDataPoint[] = [];
    const response = await worker.fetch(
      proxiedBeacon("https://analytics.example.com/api/collect"),
      createMockEnv(dataPoints),
    );

    expect(response.status).toBe(204);
    expect(dataPoints[0]?.blobs?.[3]).toBe("XX");
    expect(dataPoints[0]?.blobs?.[4]).toBe("");
  });

  it("serves the storefront's direct collect route with one 204 for a batched navigation", async () => {
    const dataPoints: AnalyticsEngineDataPoint[] = [];
    const ipLimiter = createFakeRateLimiter();
    const siteLimiter = createFakeRateLimiter();
    const env = createMockEnv(dataPoints, {
      domains: ["academy.example.com"],
      rateLimit: ipLimiter,
      siteRateLimit: siteLimiter,
    });

    const response = await worker.fetch(
      new Request("https://academy.example.com/__manhali/analytics/collect", {
        method: "POST",
        headers: {
          "Content-Type": "text/plain;charset=UTF-8",
          Origin: "https://academy.example.com",
          "User-Agent": browserUa,
          "CF-Connecting-IP": "203.0.113.80",
        },
        body: JSON.stringify({
          events: [
            { t: "beacon", p: "/courses", d: 12, sid: "tenant_direct" },
            { t: "pageview", p: "/products", sid: "tenant_direct" },
          ],
        }),
      }),
      env,
    );

    expect(response.status).toBe(204);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(dataPoints).toHaveLength(2);
    expect(dataPoints.map((point) => point.blobs?.[1])).toEqual([
      "/courses",
      "/products",
    ]);
    expect(dataPoints.map((point) => point.blobs?.[10])).toEqual([
      "beacon",
      "pageview",
    ]);
    // One unit for the request, one for the batch's second event.
    expect(ipLimiter.keys).toEqual(["203.0.113.80", "203.0.113.80"]);
  });

  it("ignores Authorization on the direct collect route and charges the public limits", async () => {
    const dataPoints: AnalyticsEngineDataPoint[] = [];
    const ipLimiter = createFakeRateLimiter();
    const siteLimiter = createFakeRateLimiter();
    const env = createMockEnv(dataPoints, {
      domains: ["academy.example.com"],
      rateLimit: ipLimiter,
      siteRateLimit: siteLimiter,
    });

    const response = await worker.fetch(
      new Request("https://academy.example.com/__manhali/analytics/collect", {
        method: "POST",
        headers: {
          "Content-Type": "text/plain;charset=UTF-8",
          Origin: "https://academy.example.com",
          Authorization: `Bearer ${env.INGEST_TOKEN}`,
          "User-Agent": browserUa,
          "CF-Connecting-IP": "203.0.113.81",
        },
        body: JSON.stringify({
          t: "pageview",
          p: "/",
          sid: "tenant_direct",
          tid: "tenant_other",
        }),
      }),
      env,
    );

    expect(response.status).toBe(204);
    // The tenant proxy forwards no Authorization header, so the direct route
    // keeps that posture: the public IP and site limits are charged and a
    // server-to-server `tid` cannot select a tenant.
    expect(ipLimiter.keys).toEqual(["203.0.113.81"]);
    expect(siteLimiter.keys).toEqual([
      "site:tenant_direct",
      "origin:academy.example.com",
    ]);
    expect(dataPoints[0]?.indexes?.[0]).toBe("tenant_direct");
  });

  it("answers only POST on the direct collect route", async () => {
    const env = createMockEnv([]);
    for (const method of ["GET", "HEAD"] as const) {
      const response = await worker.fetch(
        new Request("https://academy.example.com/__manhali/analytics/collect", {
          method,
        }),
        env,
      );
      expect(response.status, method).toBe(405);
      expect(response.headers.get("Allow")).toBe("POST");
    }
  });

  it("ignores relayed visitor geo headers on the direct collect route: the edge's own cf is the source", async () => {
    const dataPoints: AnalyticsEngineDataPoint[] = [];
    const env = createMockEnv(dataPoints, { domains: ["academy.example.com"] });
    const request = new Request(
      "https://academy.example.com/__manhali/analytics/collect",
      {
        method: "POST",
        headers: {
          "Content-Type": "text/plain;charset=UTF-8",
          Origin: "https://academy.example.com",
          "User-Agent": browserUa,
          "CF-Connecting-IP": "203.0.113.82",
          "x-manhali-visitor-country": "EG",
          "x-manhali-visitor-city": encodeURIComponent("الإسكندرية"),
        },
        body: JSON.stringify({ t: "pageview", p: "/", sid: "tenant_direct" }),
      },
    );
    Object.defineProperty(request, "cf", {
      value: { country: "SA", city: "Riyadh" },
    });

    const response = await worker.fetch(request, env);

    expect(response.status).toBe(204);
    expect(dataPoints[0]?.blobs?.[3]).toBe("SA");
    expect(dataPoints[0]?.blobs?.[4]).toBe("Riyadh");
  });

  it("serves only POST /api/collect on the service-binding entrypoint", async () => {
    const env = createMockEnv([]);
    const entrypoint = ingestEntrypoint(env);
    const admin = await entrypoint.fetch(
      new Request("https://analytics-worker.internal/api/admin/domains?tenant_id=tenant_1", {
        headers: { Authorization: `Bearer ${env.AUTH_TOKEN}` },
      }),
    );
    const tracker = await entrypoint.fetch(
      new Request("https://analytics-worker.internal/tracker.js"),
    );

    expect(admin.status).toBe(404);
    expect(tracker.status).toBe(404);
  });

  it("rejects production browser collection when the tenant has no registered domains", async () => {
    const dataPoints: AnalyticsEngineDataPoint[] = [];
    const env = createMockEnv(dataPoints, { domains: null });

    const response = await worker.fetch(
      new Request("https://analytics.example.com/api/collect", {
        method: "POST",
        headers: {
          "Content-Type": "text/plain;charset=UTF-8",
          Origin: "https://example.com",
          "User-Agent": browserUa,
        },
        body: JSON.stringify({
          t: "pageview",
          p: "/",
          sid: "tenant_without_domains",
        }),
      }),
      env,
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: "No domains registered for this site",
    });
    expect(dataPoints).toHaveLength(0);
  });

  it("accepts text/plain browser beacons for registered tenant domains", async () => {
    const dataPoints: AnalyticsEngineDataPoint[] = [];
    const env = createMockEnv(dataPoints);

    const response = await worker.fetch(
      new Request("https://analytics.example.com/api/collect", {
        method: "POST",
        headers: {
          "Content-Type": "text/plain;charset=UTF-8",
          Origin: "https://example.com",
          "User-Agent": browserUa,
        },
        body: JSON.stringify({ t: "pageview", p: "/", sid: "tenant_1" }),
      }),
      env,
    );

    expect(response.status).toBe(204);
    expect(dataPoints).toHaveLength(1);
    expect(dataPoints[0]?.indexes?.[0]).toBe("tenant_1");
  });

  it("accepts one navigation batch with the previous beacon and next pageview", async () => {
    const dataPoints: AnalyticsEngineDataPoint[] = [];
    const ipLimiter = createFakeRateLimiter();
    const siteLimiter = createFakeRateLimiter();
    const env = createMockEnv(dataPoints, {
      rateLimit: ipLimiter,
      siteRateLimit: siteLimiter,
    });

    const response = await worker.fetch(
      new Request("https://analytics.example.com/api/collect", {
        method: "POST",
        headers: {
          "Content-Type": "text/plain;charset=UTF-8",
          Origin: "https://example.com",
          "User-Agent": browserUa,
        },
        body: JSON.stringify({
          events: [
            { t: "beacon", p: "/courses", d: 7, sid: "tenant_1" },
            { t: "pageview", p: "/products", sid: "tenant_1" },
          ],
        }),
      }),
      env,
    );

    expect(response.status).toBe(204);
    expect(dataPoints).toHaveLength(2);
    expect(dataPoints.map((point) => point.blobs?.[1])).toEqual([
      "/courses",
      "/products",
    ]);
    expect(dataPoints.map((point) => point.blobs?.[10])).toEqual([
      "beacon",
      "pageview",
    ]);
    expect(ipLimiter.keys).toEqual(["unknown", "unknown"]);
    expect(siteLimiter.keys).toEqual([
      "site:tenant_1",
      "origin:example.com",
      "site:tenant_1",
      "origin:example.com",
    ]);
  });

  it("rejects the whole batch when the second event exhausts IP quota", async () => {
    const dataPoints: AnalyticsEngineDataPoint[] = [];
    const ipLimiter = createFakeRateLimiter({ results: [true, false] });
    const siteLimiter = createFakeRateLimiter();
    const env = createMockEnv(dataPoints, {
      rateLimit: ipLimiter,
      siteRateLimit: siteLimiter,
    });

    const response = await worker.fetch(
      new Request("https://analytics.example.com/api/collect", {
        method: "POST",
        headers: {
          Origin: "https://example.com",
          "User-Agent": browserUa,
          "CF-Connecting-IP": "203.0.113.70",
        },
        body: JSON.stringify({
          events: [
            { t: "beacon", p: "/courses", sid: "tenant_1" },
            { t: "pageview", p: "/products", sid: "tenant_1" },
          ],
        }),
      }),
      env,
    );

    expect(response.status).toBe(429);
    expect(ipLimiter.keys).toEqual(["203.0.113.70", "203.0.113.70"]);
    expect(siteLimiter.keys).toEqual([]);
    expect(dataPoints).toEqual([]);
  });

  it("rejects a navigation batch that mixes tenant identities", async () => {
    const dataPoints: AnalyticsEngineDataPoint[] = [];
    const env = createMockEnv(dataPoints);

    const response = await worker.fetch(
      new Request("https://analytics.example.com/api/collect", {
        method: "POST",
        headers: {
          Origin: "https://example.com",
          "User-Agent": browserUa,
        },
        body: JSON.stringify({
          events: [
            { t: "beacon", p: "/courses", sid: "tenant_1" },
            { t: "pageview", p: "/products", sid: "tenant_2" },
          ],
        }),
      }),
      env,
    );

    expect(response.status).toBe(400);
    expect(dataPoints).toHaveLength(0);
  });

  it("returns 429 with public CORS when the collect rate limit is exceeded", async () => {
    const limiter = createFakeRateLimiter({ success: false });
    const dataPoints: AnalyticsEngineDataPoint[] = [];
    const env = createMockEnv(dataPoints, { rateLimit: limiter });

    const response = await worker.fetch(
      new Request("https://analytics.example.com/api/collect", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://example.com",
          "User-Agent": browserUa,
          "CF-Connecting-IP": "203.0.113.50",
        },
        body: JSON.stringify({ t: "pageview", p: "/", sid: "tenant_1" }),
      }),
      env,
    );

    expect(response.status).toBe(429);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    await expect(response.json()).resolves.toMatchObject({
      error: "Too many requests",
    });
    expect(limiter.keys).toEqual(["203.0.113.50"]);
    expect(dataPoints).toHaveLength(0);
  });

  it("applies site and origin quotas before tenant-domain KV resolution", async () => {
    const siteLimiter = createFakeRateLimiter({ success: false });
    const dataPoints: AnalyticsEngineDataPoint[] = [];
    let kvReads = 0;
    const env = {
      ...createMockEnv(dataPoints, { siteRateLimit: siteLimiter }),
      DOMAINS_KV: {
        get: async () => {
          kvReads += 1;
          return JSON.stringify(["example.com"]);
        },
      } as KVNamespace,
    };

    const response = await worker.fetch(
      new Request("https://analytics.example.com/api/collect", {
        method: "POST",
        headers: {
          Origin: "https://example.com",
          "User-Agent": browserUa,
          "CF-Connecting-IP": "203.0.113.60",
        },
        body: JSON.stringify({ t: "pageview", p: "/", sid: "tenant_quota" }),
      }),
      env,
    );

    expect(response.status).toBe(429);
    expect(siteLimiter.keys).toEqual([
      "site:tenant_quota",
      "origin:example.com",
    ]);
    expect(kvReads).toBe(0);
    expect(dataPoints).toHaveLength(0);
  });

  it("fails closed when either production or sandbox collect limiter is missing", async () => {
    const dataPoints: AnalyticsEngineDataPoint[] = [];
    const request = () =>
      new Request("https://analytics.example.com/api/collect", {
        method: "POST",
        headers: { Origin: "https://example.com", "User-Agent": browserUa },
        body: JSON.stringify({ t: "pageview", p: "/", sid: "tenant_1" }),
      });

    for (const environment of ["production", "staging"] as const) {
      const withoutIp = {
        ...createMockEnv(dataPoints),
        ENVIRONMENT: environment,
        COLLECT_RATE_LIMIT: undefined,
      } as unknown as Env;
      const withoutSite = {
        ...createMockEnv(dataPoints),
        ENVIRONMENT: environment,
        SITE_COLLECT_RATE_LIMIT: undefined,
      } as unknown as Env;
      expect((await worker.fetch(request(), withoutIp)).status).toBe(503);
      expect((await worker.fetch(request(), withoutSite)).status).toBe(503);
    }
    expect(dataPoints).toHaveLength(0);
  });

  it("fails closed when the production or sandbox rate-limit binding throws", async () => {
    const dataPoints: AnalyticsEngineDataPoint[] = [];
    for (const environment of ["production", "staging"] as const) {
      const env = {
        ...createMockEnv(dataPoints, {
          rateLimit: createFakeRateLimiter({ throws: true }),
        }),
        ENVIRONMENT: environment,
      };
      const response = await worker.fetch(
        new Request("https://analytics.example.com/api/collect", {
          method: "POST",
          headers: {
            Origin: "https://example.com",
            "User-Agent": browserUa,
          },
          body: JSON.stringify({ t: "pageview", p: "/", sid: "tenant_1" }),
        }),
        env,
      );

      expect(response.status).toBe(503);
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    }
    expect(dataPoints).toHaveLength(0);
  });

  it("fails closed when the production or sandbox site limiter throws", async () => {
    const dataPoints: AnalyticsEngineDataPoint[] = [];
    for (const environment of ["production", "staging"] as const) {
      const env = {
        ...createMockEnv(dataPoints, {
          siteRateLimit: createFakeRateLimiter({ throws: true }),
        }),
        ENVIRONMENT: environment,
      };
      const response = await worker.fetch(
        new Request("https://analytics.example.com/api/collect", {
          method: "POST",
          headers: { Origin: "https://example.com", "User-Agent": browserUa },
          body: JSON.stringify({ t: "pageview", p: "/", sid: "tenant_1" }),
        }),
        env,
      );

      expect(response.status).toBe(503);
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    }
    expect(dataPoints).toHaveLength(0);
  });

  it("allows controlled local development when the rate limiter is unavailable", async () => {
    const dataPoints: AnalyticsEngineDataPoint[] = [];
    const env = {
      ...createMockEnv(dataPoints, {
        rateLimit: createFakeRateLimiter({ throws: true }),
      }),
      ENVIRONMENT: "development",
    };

    const response = await worker.fetch(
      new Request("https://analytics.example.com/api/collect", {
        method: "POST",
        headers: {
          Origin: "https://example.com",
          "User-Agent": browserUa,
        },
        body: JSON.stringify({ t: "pageview", p: "/", sid: "tenant_dev" }),
      }),
      env,
    );

    expect(response.status).toBe(204);
    expect(dataPoints).toHaveLength(1);
  });

  it("skips the collect rate limit for authenticated server-to-server ingest", async () => {
    const limiter = createFakeRateLimiter({ success: false });
    const siteLimiter = createFakeRateLimiter({ success: false });
    const dataPoints: AnalyticsEngineDataPoint[] = [];
    const env = createMockEnv(dataPoints, {
      rateLimit: limiter,
      siteRateLimit: siteLimiter,
    });

    const response = await worker.fetch(
      new Request("https://analytics.example.com/api/collect", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer ingest-secret",
          Origin: "https://example.com",
          "User-Agent": browserUa,
          "CF-Connecting-IP": "203.0.113.50",
        },
        body: JSON.stringify({
          t: "pageview",
          p: "/",
          tid: "tenant_1",
        }),
      }),
      env,
    );

    expect(response.status).toBe(204);
    expect(limiter.keys).toHaveLength(0);
    expect(siteLimiter.keys).toHaveLength(0);
    expect(dataPoints).toHaveLength(1);
  });

  it("does not treat a Bearer header without a valid tid as server-to-server ingest", async () => {
    const limiter = createFakeRateLimiter({ success: false });
    const siteLimiter = createFakeRateLimiter({ success: false });
    const dataPoints: AnalyticsEngineDataPoint[] = [];
    const env = createMockEnv(dataPoints, {
      rateLimit: limiter,
      siteRateLimit: siteLimiter,
    });

    const response = await worker.fetch(
      new Request("https://analytics.example.com/api/collect", {
        method: "POST",
        headers: {
          Authorization: "Bearer ingest-secret",
          Origin: "https://example.com",
          "User-Agent": browserUa,
          "CF-Connecting-IP": "203.0.113.51",
        },
        body: JSON.stringify({
          t: "pageview",
          p: "/",
          sid: "tenant_1",
        }),
      }),
      env,
    );

    expect(response.status).toBe(429);
    expect(limiter.keys).toEqual(["203.0.113.51"]);
    expect(siteLimiter.keys).toHaveLength(0);
    expect(dataPoints).toHaveLength(0);
  });

  it("records authenticated server-to-server events sent with a library user agent", async () => {
    const dataPoints: AnalyticsEngineDataPoint[] = [];
    const env = createMockEnv(dataPoints);

    const response = await worker.fetch(
      new Request("https://analytics.example.com/api/collect", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer ingest-secret",
          "User-Agent": "undici",
          "CF-Connecting-IP": "203.0.113.80",
        },
        body: JSON.stringify({ t: "pageview", p: "/", tid: "tenant_backend" }),
      }),
      env,
    );

    expect(response.status).toBe(204);
    expect(dataPoints).toHaveLength(1);
    expect(dataPoints[0]?.indexes?.[0]).toBe("tenant_backend");
  });

  it("still drops bot user agents on the public collect path", async () => {
    const dataPoints: AnalyticsEngineDataPoint[] = [];
    const env = createMockEnv(dataPoints);

    const response = await worker.fetch(
      new Request("https://analytics.example.com/api/collect", {
        method: "POST",
        headers: {
          "Content-Type": "text/plain;charset=UTF-8",
          Origin: "https://example.com",
          "User-Agent": "curl/8.4.0",
          "CF-Connecting-IP": "203.0.113.81",
        },
        body: JSON.stringify({ t: "pageview", p: "/", sid: "tenant_1" }),
      }),
      env,
    );

    expect(response.status).toBe(204);
    expect(dataPoints).toHaveLength(0);
  });

  it("rejects service-binding collects that do not forward the visitor IP", async () => {
    const dataPoints: AnalyticsEngineDataPoint[] = [];
    const request = proxiedBeacon();
    request.headers.delete("CF-Connecting-IP");

    const response = await ingestEntrypoint(createMockEnv(dataPoints)).fetch(
      request,
    );

    expect(response.status).toBe(400);
    expect(dataPoints).toHaveLength(0);
  });

  it("allows service-binding collects without a forwarded IP in development", async () => {
    const dataPoints: AnalyticsEngineDataPoint[] = [];
    const request = proxiedBeacon(undefined, {});
    request.headers.delete("CF-Connecting-IP");

    const response = await ingestEntrypoint({
      ...createMockEnv(dataPoints),
      ENVIRONMENT: "development",
    }).fetch(request);

    expect(response.status).toBe(204);
    expect(dataPoints).toHaveLength(1);
  });

  it("fails closed when FINGERPRINT_SECRET is missing", async () => {
    const dataPoints: AnalyticsEngineDataPoint[] = [];
    const env = { ...createMockEnv(dataPoints), FINGERPRINT_SECRET: "" };

    const response = await worker.fetch(
      new Request("https://analytics.example.com/api/collect", {
        method: "POST",
        headers: { Origin: "https://example.com", "User-Agent": browserUa },
        body: JSON.stringify({ t: "pageview", p: "/", sid: "tenant_1" }),
      }),
      env,
    );

    expect(response.status).toBe(500);
    expect(dataPoints).toHaveLength(0);
  });

  it("strips control characters from paths, UTM fields, and server-to-server cities", async () => {
    const dataPoints: AnalyticsEngineDataPoint[] = [];
    const env = createMockEnv(dataPoints);

    const response = await worker.fetch(
      new Request("https://analytics.example.com/api/collect", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer ingest-secret",
          "CF-Connecting-IP": "203.0.113.83",
        },
        body: JSON.stringify({
          t: "pageview",
          p: "/courses\n\u0000\t",
          tid: "tenant_clean",
          us: "news\u0007letter",
          um: "em\u0000ail",
          uc: "camp\u001faign",
          ci: "Cai\u0000ro",
        }),
      }),
      env,
    );

    expect(response.status).toBe(204);
    const blobs = dataPoints[0]?.blobs ?? [];
    expect(blobs[1]).toBe("/courses");
    expect(blobs[4]).toBe("Cairo");
    expect(blobs[7]).toBe("newsletter");
    expect(blobs[8]).toBe("email");
    expect(blobs[9]).toBe("campaign");
  });

  it("logs at most one rate-limit trip per scope per window", async () => {
    const originalWarn = console.warn;
    const logged: string[] = [];
    console.warn = (...args: unknown[]) => {
      logged.push(String(args[0]));
    };
    try {
      const env = createMockEnv([], {
        rateLimit: createFakeRateLimiter({ success: false }),
      });
      const request = () =>
        new Request("https://analytics.example.com/api/collect", {
          method: "POST",
          headers: {
            Origin: "https://example.com",
            "User-Agent": browserUa,
            "CF-Connecting-IP": "203.0.113.84",
          },
          body: JSON.stringify({ t: "pageview", p: "/", sid: "tenant_1" }),
        });

      expect((await worker.fetch(request(), env)).status).toBe(429);
      expect((await worker.fetch(request(), env)).status).toBe(429);

      const trips = logged.filter((line) =>
        line.includes("rate_limit_tripped"),
      );
      expect(trips.length).toBeLessThanOrEqual(1);
    } finally {
      console.warn = originalWarn;
    }
  });
});

describe("tracker script", () => {
  it("falls back when sendBeacon cannot queue a collect request", () => {
    const script = getTrackerScript("https://analytics.example.com/api/collect", "tenant_1");

    expect(script).toContain("navigator.sendBeacon&&navigator.sendBeacon(e,b)");
    expect(script).toContain("keepalive:true");
    expect(script).toContain("\"Content-Type\":\"text/plain;charset=UTF-8\"");
  });

  it("sends one collect request for a client-side navigation", () => {
    const script = getTrackerScript(
      "https://analytics.example.com/api/collect",
      "tenant_1",
    );

    expect(script).toContain("events:[previous,next]");
  });

  it("serves a script that parses as JavaScript", () => {
    const script = getTrackerScript(
      "https://analytics.example.com/api/collect",
      "tenant_1",
    );

    expect(() => new Function(script)).not.toThrow();
  });
});

// ─── Domain Allowlist Enforcement (collect) ──────────────────────────────────

describe("domain allowlist on collect", () => {
  // Each test uses a unique sid so the module-level per-isolate domain cache
  // (keyed by sid) never leaks a previous test's allowlist into this one.
  function collect(
    env: Env,
    origin: string,
    sid: string,
  ): Promise<Response> {
    return worker.fetch(
      new Request("https://analytics.example.com/api/collect", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: origin,
          "User-Agent": browserUa,
        },
        body: JSON.stringify({ t: "pageview", p: "/", sid }),
      }),
      env,
    );
  }

  it("rejects an origin not in the tenant's allowlist", async () => {
    const dataPoints: AnalyticsEngineDataPoint[] = [];
    const env = createMockEnv(dataPoints, { domains: ["example.com"] });
    const res = await collect(env, "https://evil.com", "reject_tenant");
    expect(res.status).toBe(400);
    expect(dataPoints).toHaveLength(0);
  });

  it("rejects a site with no registered domains by default", async () => {
    const dataPoints: AnalyticsEngineDataPoint[] = [];
    const env = createMockEnv(dataPoints, { domains: null });
    const res = await collect(env, "https://example.com", "noreg_tenant");
    expect(res.status).toBe(400);
    expect(dataPoints).toHaveLength(0);
  });

  it("allows an unregistered site only when ALLOW_UNREGISTERED_DOMAINS=true", async () => {
    const dataPoints: AnalyticsEngineDataPoint[] = [];
    const env = createMockEnv(dataPoints, {
      domains: null,
      allowUnregistered: "true",
    });
    const res = await collect(env, "https://example.com", "grace_tenant");
    expect(res.status).toBe(204);
    expect(dataPoints).toHaveLength(1);
  });

  it("treats a registered-but-empty allowlist as deny-all", async () => {
    const dataPoints: AnalyticsEngineDataPoint[] = [];
    const env = createMockEnv(dataPoints, {
      domains: [],
      allowUnregistered: "true",
    });
    const res = await collect(env, "https://example.com", "empty_tenant");
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      error: "This site has no allowed origins",
    });
    expect(dataPoints).toHaveLength(0);
  });
});

// ─── Authenticated API Surface ───────────────────────────────────────────────

describe("authenticated API surface", () => {
  it("marks private responses no-store", async () => {
    const env = createMockEnv([]);
    const allowed = await worker.fetch(
      new Request(
        "https://analytics.example.com/api/admin/domains?tenant_id=tenant_1",
        { headers: { Authorization: "Bearer admin-secret" } },
      ),
      env,
    );
    const denied = await worker.fetch(
      new Request(
        "https://analytics.example.com/api/admin/domains?tenant_id=tenant_1",
      ),
      env,
    );

    expect(allowed.status).toBe(200);
    expect(allowed.headers.get("Cache-Control")).toBe("no-store");
    expect(denied.status).toBe(401);
    expect(denied.headers.get("Cache-Control")).toBe("no-store");
  });

  it("answers known paths reached with the wrong method with 405 and Allow", async () => {
    const env = createMockEnv([]);
    const cases: Array<{ request: Request; allow: string }> = [
      {
        request: new Request("https://analytics.example.com/api/collect"),
        allow: "POST",
      },
      {
        request: new Request("https://analytics.example.com/health", {
          method: "POST",
        }),
        allow: "GET, HEAD",
      },
      {
        request: new Request("https://analytics.example.com/tracker.js", {
          method: "POST",
        }),
        allow: "GET, HEAD",
      },
      {
        request: new Request(
          "https://analytics.example.com/api/overview?tenant_id=tenant_1",
          {
            method: "POST",
            headers: { Authorization: "Bearer admin-secret" },
          },
        ),
        allow: "GET, HEAD",
      },
      {
        request: new Request("https://analytics.example.com/api/admin/token", {
          headers: { Authorization: "Bearer admin-secret" },
        }),
        allow: "POST",
      },
    ];

    for (const { request, allow } of cases) {
      const response = await worker.fetch(request, env);
      expect(response.status).toBe(405);
      expect(response.headers.get("Allow")).toBe(allow);
    }
  });

  it("routes each token type through its own query limiter", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ data: [] }), {
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    try {
      const scopedToken = await createScopedToken(
        "admin-secret",
        "tenant_1",
        3600,
      );
      const scopedThrottled = createMockEnv([], {
        queryRateLimit: createFakeRateLimiter({ success: false }),
        adminQueryRateLimit: createFakeRateLimiter(),
      });
      const adminThrottled = createMockEnv([], {
        queryRateLimit: createFakeRateLimiter(),
        adminQueryRateLimit: createFakeRateLimiter({ success: false }),
      });
      const query = (env: Env, token: string) =>
        worker.fetch(
          new Request(
            "https://analytics.example.com/api/overview?tenant_id=tenant_1",
            { headers: { Authorization: `Bearer ${token}` } },
          ),
          env,
        );

      expect((await query(scopedThrottled, scopedToken)).status).toBe(429);
      expect(
        (await query(scopedThrottled, scopedThrottled.AUTH_TOKEN)).status,
      ).toBe(200);
      expect(
        (await query(adminThrottled, adminThrottled.AUTH_TOKEN)).status,
      ).toBe(429);
      expect((await query(adminThrottled, scopedToken)).status).toBe(200);
    } finally {
      globalThis.fetch = originalFetch;
      clearAnalyticsQueryCache();
    }
  });

  it("throttles failed authentication attempts", async () => {
    const request = () =>
      new Request(
        "https://analytics.example.com/api/overview?tenant_id=tenant_1",
        {
          headers: {
            Authorization: "Bearer wrong-token",
            "CF-Connecting-IP": "203.0.113.90",
          },
        },
      );
    const quotaAvailable = createMockEnv([], {
      queryRateLimit: createFakeRateLimiter(),
    });
    const quotaExhausted = createMockEnv([], {
      queryRateLimit: createFakeRateLimiter({ success: false }),
    });

    expect((await worker.fetch(request(), quotaAvailable)).status).toBe(401);
    expect((await worker.fetch(request(), quotaExhausted)).status).toBe(429);
  });

  it("classifies an upstream SQL timeout as an Analytics Engine query failure", async () => {
    const originalFetch = globalThis.fetch;
    const originalConsoleError = console.error;
    const logged: string[] = [];
    globalThis.fetch = (async () => {
      throw Object.assign(new Error("The operation was aborted"), {
        name: "TimeoutError",
      });
    }) as typeof fetch;
    console.error = (...args: unknown[]) => {
      logged.push(String(args[0]));
    };
    try {
      const response = await worker.fetch(
        new Request(
          "https://analytics.example.com/api/realtime?tenant_id=tenant_timeout",
          { headers: { Authorization: "Bearer admin-secret" } },
        ),
        createMockEnv([]),
      );

      expect(response.status).toBe(500);
      expect(JSON.parse(logged[0] ?? "{}")).toMatchObject({
        event: "analytics_api_request_failed",
        path: "/api/realtime",
        errorName: "AnalyticsEngineQueryError",
        upstreamStatus: 0,
        upstreamRayId: null,
      });
    } finally {
      globalThis.fetch = originalFetch;
      console.error = originalConsoleError;
      clearAnalyticsQueryCache();
    }
  });
});

// ─── Admin Domain Management ─────────────────────────────────────────────────

describe("admin domain management", () => {
  it("serializes concurrent domain writes so neither add is lost", async () => {
    const store = new Map<string, string>();
    const kv = {
      get: async (key: string) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return store.get(key) ?? null;
      },
      put: async (key: string, value: string) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        store.set(key, value);
      },
    } as unknown as KVNamespace;
    const env = { ...createMockEnv([]), DOMAINS_KV: kv };

    const addDomain = (domain: string) =>
      worker.fetch(
        new Request(
          "https://analytics.example.com/api/admin/domains?tenant_id=tenant_locked",
          {
            method: "POST",
            headers: {
              Authorization: "Bearer admin-secret",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ domain }),
          },
        ),
        env,
      );

    const [first, second] = await Promise.all([
      addDomain("first.example.com"),
      addDomain("second.example.com"),
    ]);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(JSON.parse(store.get("domains:tenant_locked") ?? "[]")).toEqual([
      "first.example.com",
      "second.example.com",
    ]);
  });
});

const browserUa =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

interface MockEnvOptions {
  /** Allowlist returned by the mock KV. `null` = no KV entry (unregistered). */
  domains?: string[] | null;
  allowUnregistered?: string;
  rateLimit?: FakeRateLimiter;
  siteRateLimit?: FakeRateLimiter;
  queryRateLimit?: FakeRateLimiter;
  adminQueryRateLimit?: FakeRateLimiter;
}

interface FakeRateLimiter extends RateLimit {
  keys: string[];
}

function createFakeRateLimiter(
  opts: {
    success?: boolean;
    throws?: boolean;
    results?: readonly boolean[];
  } = {},
): FakeRateLimiter {
  const keys: string[] = [];
  return {
    keys,
    async limit({ key }: RateLimitOptions) {
      keys.push(key);
      if (opts.throws) throw new Error("rate limiter unavailable");
      const sequenced = opts.results?.[keys.length - 1];
      return { success: sequenced ?? opts.success ?? true };
    },
  };
}

function createMockEnv(
  dataPoints: AnalyticsEngineDataPoint[],
  opts: MockEnvOptions = {},
): Env {
  const domainsValue = opts.domains === undefined ? ["example.com"] : opts.domains;
  const domainsKv = {
    get: async () =>
      domainsValue === null ? null : JSON.stringify(domainsValue),
  } as KVNamespace;

  return {
    ANALYTICS: {
      writeDataPoint(event?: AnalyticsEngineDataPoint): void {
        dataPoints.push(event ?? {});
      },
    },
    DOMAINS_KV: domainsKv,
    COLLECT_RATE_LIMIT: opts.rateLimit ?? createFakeRateLimiter(),
    SITE_COLLECT_RATE_LIMIT:
      opts.siteRateLimit ?? createFakeRateLimiter(),
    QUERY_RATE_LIMIT: opts.queryRateLimit ?? createFakeRateLimiter(),
    QUERY_RATE_LIMIT_ADMIN: opts.adminQueryRateLimit,
    AUTH_TOKEN: "admin-secret",
    CF_API_TOKEN: "cf-secret",
    FINGERPRINT_SECRET: "fingerprint-secret",
    INGEST_TOKEN: "ingest-secret",
    ACCOUNT_ID: "account",
    ENVIRONMENT: "production",
    ALLOW_UNREGISTERED_DOMAINS: opts.allowUnregistered ?? "false",
  };
}
