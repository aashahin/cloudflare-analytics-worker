// What a dashboard costs in Analytics SQL queries and in query quota, and how the one fleet-wide "online now"
// statement answers each academy with its own number only.

import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";

import type { Env } from "../src/env.ts";
import worker from "../src/index.ts";
import { clearAnalyticsQueryCache, getRealtime } from "../src/lib/query.ts";
import { createScopedToken } from "../src/lib/auth.ts";
import { fakeAnalyticsSql, sqlFailure, type AnalyticsRow, type FakeAnalyticsSql } from "./fake-analytics-sql.ts";

const START = Date.parse("2026-12-22T10:00:00.000Z");
const FLEET_LIMIT = 10_000;
const originalCaches = Object.getOwnPropertyDescriptor(globalThis, "caches");

let now: number;

/** Lets `seconds` pass for every clock the Worker reads. */
function pass(seconds: number): void {
  now += seconds * 1000;
  setSystemTime(new Date(now));
}

beforeEach(() => {
  now = START;
  setSystemTime(new Date(now));
  const stored = new Map<string, { body: string; expiresAt: number }>();
  const cache = {
    match: async (request: Request) => {
      const hit = stored.get(request.url);
      return hit === undefined || hit.expiresAt <= Date.now() ? undefined : new Response(hit.body);
    },
    put: async (request: Request, response: Response) => {
      const maxAge = Number(/max-age=(\d+)/.exec(response.headers.get("cache-control") ?? "")?.[1]);
      stored.set(request.url, { body: await response.text(), expiresAt: Date.now() + maxAge * 1000 });
    },
    delete: async (request: Request) => stored.delete(request.url),
  };
  Object.defineProperty(globalThis, "caches", { configurable: true, value: { open: async () => cache } });
  clearAnalyticsQueryCache();
});

afterEach(() => {
  setSystemTime();
  if (originalCaches === undefined) Reflect.deleteProperty(globalThis, "caches");
  else Object.defineProperty(globalThis, "caches", originalCaches);
  clearAnalyticsQueryCache();
});

interface Limiter {
  readonly keys: string[];
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

function limiter(allow: (key: string) => boolean = () => true): Limiter {
  const keys: string[] = [];
  return {
    keys,
    async limit({ key }) {
      keys.push(key);
      return { success: allow(key) };
    },
  };
}

function environment(sql: FakeAnalyticsSql, limits: { own?: Limiter; admin?: Limiter } = {}): Env {
  return {
    ENVIRONMENT: "production",
    ANALYTICS_SQL: sql.binding,
    AUTH_TOKEN: "admin-secret",
    FINGERPRINT_SECRET: "fingerprint-secret",
    QUERY_RATE_LIMIT: limits.own ?? limiter(),
    QUERY_RATE_LIMIT_ADMIN: limits.admin ?? limiter(),
  } as unknown as Env;
}

const get = (env: Env, path: string, tenantId: string, token = "admin-secret") =>
  worker.fetch(
    new Request(`https://analytics.example.com/api/${path}?tenant_id=${tenantId}`, {
      headers: { Authorization: `Bearer ${token}` },
    }),
    env,
  );

const isFleet = (sql: string) => sql.includes("GROUP BY index1");

const fleet = (rows: AnalyticsRow[], own: AnalyticsRow[] = []) => (sql: string) => (isFleet(sql) ? rows : own);

/** A fleet answer cut off at its limit, without `tenant_small`. */
const fullFleet: AnalyticsRow[] = Array.from({ length: FLEET_LIMIT }, (_, index) => ({
  index1: `tenant_${index}`,
  visitors: "9",
}));

describe("the queries one dashboard costs", () => {
  it("is overview 1 + sections 5 + live 1 when cold, and none while warm", async () => {
    const sql = fakeAnalyticsSql();
    const env = environment(sql);
    const open = async () => {
      for (const path of ["overview", "sections", "realtime"]) {
        expect((await get(env, path, "tenant_1")).status).toBe(200);
      }
    };

    await open();
    expect(sql.sql).toHaveLength(1 + 5 + 1);
    expect(sql.sql.filter(isFleet)).toHaveLength(1);

    pass(30);
    await open();
    expect(sql.sql).toHaveLength(1 + 5 + 1);
  });

  it("is one live query a minute however many academies are open", async () => {
    const sql = fakeAnalyticsSql(fleet([{ index1: "tenant_7", visitors: "4" }]));
    const env = environment(sql);
    const openAll = () =>
      Promise.all(Array.from({ length: 1000 }, (_, index) => getRealtime(env, `tenant_${index}`)));

    const counts = await openAll();
    expect(sql.sql).toHaveLength(1);
    expect(counts[7]?.currentVisitors).toBe(4);
    expect(counts.filter((count) => count.currentVisitors !== 0)).toHaveLength(1);

    pass(59);
    await openAll();
    expect(sql.sql).toHaveLength(1);

    pass(1);
    await openAll();
    expect(sql.sql).toHaveLength(2);
  });
});

describe("the online count", () => {
  it("is one statement naming no academy, answered with the caller's own number only", async () => {
    const sql = fakeAnalyticsSql(
      fleet([
        { index1: "tenant_a", visitors: "12" },
        { index1: "tenant_b", visitors: "3" },
      ]),
    );
    const env = environment(sql);

    const body = await (await get(env, "realtime", "tenant_b")).text();
    expect(JSON.parse(body)).toEqual({ currentVisitors: 3, asOf: new Date(START).toISOString(), stale: false });
    expect(body).not.toContain("tenant_a");
    expect((await getRealtime(env, "tenant_absent")).currentVisitors).toBe(0);
    // An id that only prefixes another is its own academy.
    expect((await getRealtime(env, "tenant_")).currentVisitors).toBe(0);

    expect(sql.sql).toHaveLength(1);
    expect(sql.sql[0]).toContain("COUNT(DISTINCT blob3) AS visitors");
    expect(sql.sql[0]).toContain("blob11 = 'pageview'");
    expect(sql.sql[0]).toContain("timestamp >= NOW() - INTERVAL '30' MINUTE");
    expect(sql.sql[0]).toContain(`ORDER BY visitors DESC`);
    expect(sql.sql[0]).toContain(`LIMIT ${FLEET_LIMIT}`);
    expect(sql.sql[0]).not.toContain("tenant_");
  });

  it("asks for an academy's own count when a full fleet answer may have cut it off", async () => {
    const sql = fakeAnalyticsSql(fleet(fullFleet, [{ current_visitors: "2" }]));
    const env = environment(sql);

    expect((await getRealtime(env, "tenant_5")).currentVisitors).toBe(9);
    expect(sql.sql).toHaveLength(1);

    expect((await getRealtime(env, "tenant_small")).currentVisitors).toBe(2);
    expect((await getRealtime(env, "tenant_small")).currentVisitors).toBe(2);
    expect(sql.sql).toHaveLength(2);
    expect(sql.sql[1]).toContain("blob1 = 'tenant_small'");
  });

  it("fails, rather than reporting nobody, when that own count is refused", async () => {
    const sql = fakeAnalyticsSql((statement) => {
      if (isFleet(statement)) return fullFleet;
      throw sqlFailure(true);
    });

    await expect(getRealtime(environment(sql), "tenant_small")).rejects.toThrow("temporary");
  });
});

describe("the query quotas", () => {
  it("gives each academy its own 60 a minute under the admin token, apart from the shared guard", async () => {
    const own = limiter();
    const admin = limiter();
    const env = environment(fakeAnalyticsSql(), { own, admin });

    expect((await get(env, "realtime", "tenant_1")).status).toBe(200);

    expect(own.keys).toEqual([expect.stringMatching(/^tenant:tenant_1:token:[0-9a-f]{32}$/)]);
    expect(admin.keys).toEqual([expect.stringMatching(/^token:[0-9a-f]{32}$/)]);
  });

  it("never charges the shared bucket for a request the academy's own quota refused", async () => {
    const own = limiter((key) => !key.startsWith("tenant:tenant_busy:"));
    const admin = limiter();
    const sql = fakeAnalyticsSql();
    const env = environment(sql, { own, admin });

    expect((await get(env, "realtime", "tenant_busy")).status).toBe(429);
    expect(admin.keys).toHaveLength(0);
    expect(sql.sql).toHaveLength(0);
    expect((await get(env, "realtime", "tenant_quiet")).status).toBe(200);
  });

  it("keeps a scoped token on the academy limiter alone", async () => {
    const own = limiter();
    const admin = limiter();
    const env = environment(fakeAnalyticsSql(), { own, admin });
    const token = await createScopedToken("admin-secret", "tenant_1", 3600);

    expect((await get(env, "realtime", "tenant_1", token)).status).toBe(200);
    expect(own.keys).toHaveLength(2);
    expect(admin.keys).toHaveLength(0);
  });
});
