// How a refused query behaves: the remembered failure, the breaker, the stand-in answer with its own age, the HTTP
// refusals and the one operational signal. Time is driven with `setSystemTime`; the colo cache honours `max-age`.

import { afterEach, beforeEach, describe, expect, it, jest, setSystemTime } from "bun:test";

import type { Env } from "../src/env.ts";
import worker from "../src/index.ts";
import {
  AnalyticsEngineQueryError,
  clearAnalyticsQueryCache,
  getDashboardSections,
  getOverview,
  getRealtime,
  getTopPages,
} from "../src/lib/query.ts";
import { hashCacheKey } from "../src/lib/query-cache.ts";
import { fakeAnalyticsSql, refusing, sqlFailure, type FakeAnalyticsSql } from "./fake-analytics-sql.ts";

const START = Date.parse("2026-12-22T10:00:00.000Z");
const originalCaches = Object.getOwnPropertyDescriptor(globalThis, "caches");
const originalConsole = { warn: console.warn, error: console.error };

let stored: Map<string, { body: string; expiresAt: number }>;
let points: AnalyticsEngineDataPoint[];
let now: number;

/** Lets `seconds` pass for every clock the Worker reads. */
function pass(seconds: number): void {
  now += seconds * 1000;
  setSystemTime(new Date(now));
}

beforeEach(() => {
  now = START;
  setSystemTime(new Date(now));
  stored = new Map();
  points = [];
  console.warn = () => undefined;
  console.error = () => undefined;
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
  Object.assign(console, originalConsole);
  if (originalCaches === undefined) Reflect.deleteProperty(globalThis, "caches");
  else Object.defineProperty(globalThis, "caches", originalCaches);
  clearAnalyticsQueryCache();
});

function environment(sql: FakeAnalyticsSql): Env {
  const limiter = { limit: async () => ({ success: true }) };
  return {
    ENVIRONMENT: "production",
    ANALYTICS_SQL: sql.binding,
    AUTH_TOKEN: "admin-secret",
    FINGERPRINT_SECRET: "fingerprint-secret",
    QUERY_RATE_LIMIT: limiter,
    TENANT_ANALYTICS: { writeDataPoint: (point: AnalyticsEngineDataPoint) => void points.push(point) },
  } as unknown as Env;
}

const answer = (views: number) => () => [{ total_views: views, current_visitors: views, page_path: "/", views }];

async function failureOf(run: () => Promise<unknown>): Promise<AnalyticsEngineQueryError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof AnalyticsEngineQueryError) return error;
    throw error;
  }
  throw new Error("expected the read to fail");
}

const signal = (kind: "temporary" | "permanent") => ({
  indexes: ["ops"],
  blobs: ["signal", "analytics-read-failed", kind],
  doubles: [1],
});

describe("a remembered temporary failure", () => {
  it("costs one query for ten concurrent callers", async () => {
    const sql = fakeAnalyticsSql(async () => {
      await Bun.sleep(20);
      throw sqlFailure(true);
    });
    const env = environment(sql);

    const results = await Promise.all(
      Array.from({ length: 10 }, () => failureOf(() => getOverview(env, "tenant_1", 30))),
    );

    expect(sql.sql).toHaveLength(1);
    expect(results.map((error) => [error.failure, error.retryAfter])).toEqual(Array(10).fill(["temporary", 15]));
  });

  it("stops querying for 15, 30, 60 and then 120 s, and starts over after a success", async () => {
    const sql = fakeAnalyticsSql(refusing(true));
    const env = environment(sql);
    const read = () => failureOf(() => getOverview(env, "tenant_1", 30));

    for (const [index, block] of [15, 30, 60, 120, 120].entries()) {
      expect((await read()).retryAfter).toBe(block);
      expect(sql.sql).toHaveLength(index + 1);
      pass(block - 1);
      // Remembered in the colo cache too: a fresh isolate does not query either.
      clearAnalyticsQueryCache();
      expect((await read()).retryAfter).toBe(1);
      expect(sql.sql).toHaveLength(index + 1);
      pass(1);
    }

    sql.answer = answer(7);
    await getOverview(env, "tenant_1", 30);
    sql.answer = refusing(true);
    pass(2 * 60 * 60);
    expect((await read()).retryAfter).toBe(15);
  });

  it("serves the last answer with its own age, however often the query keeps failing", async () => {
    const sql = fakeAnalyticsSql(answer(7));
    const env = environment(sql);
    const fresh = await getOverview(env, "tenant_1", 30);
    expect(fresh).toMatchObject({ totalViews: 7, stale: false, asOf: new Date(START).toISOString() });

    sql.answer = refusing(true);
    for (const wait of [61, 1, 20, 40, 200]) {
      pass(wait);
      expect(await getOverview(env, "tenant_1", 30)).toMatchObject({
        totalViews: 7,
        stale: true,
        asOf: new Date(START).toISOString(),
      });
    }
    // A stand-in is never stored as a fresh answer: an hour after the read it is gone.
    pass(60 * 60);
    expect((await failureOf(() => getOverview(env, "tenant_1", 30))).failure).toBe("temporary");
  });

  it("stops every query of the isolate for 30 s after five failures without a success", async () => {
    const sql = fakeAnalyticsSql(refusing(true));
    const env = environment(sql);
    for (const tenant of ["a", "b", "c", "d", "e"]) await failureOf(() => getOverview(env, tenant, 30));
    expect(sql.sql).toHaveLength(5);

    expect((await failureOf(() => getOverview(env, "f", 30))).retryAfter).toBe(30);
    pass(29);
    await failureOf(() => getOverview(env, "g", 30));
    expect(sql.sql).toHaveLength(5);

    pass(1);
    sql.answer = answer(1);
    expect((await getOverview(env, "f", 30)).totalViews).toBe(1);
    expect(sql.sql).toHaveLength(6);
  });

  it("does not open the breaker while queries still succeed, or across more than a minute", async () => {
    const sql = fakeAnalyticsSql((statement) => {
      if (statement.includes("'good'")) return answer(1)();
      throw sqlFailure(true);
    });
    const env = environment(sql);
    for (const tenant of ["a", "b", "c", "d"]) await failureOf(() => getOverview(env, tenant, 30));
    await getOverview(env, "good", 30);
    for (const tenant of ["e", "f", "g", "h"]) await failureOf(() => getOverview(env, tenant, 30));
    pass(61);
    for (const tenant of ["i", "j"]) await failureOf(() => getOverview(env, tenant, 30));

    expect(sql.sql).toHaveLength(11);
  });
});

describe("a source that never answers", () => {
  /** Moves the fake clock, letting what each timer woke run before the next. */
  async function run(ms: number): Promise<void> {
    for (let done = 0; done < ms; done += 25) {
      jest.advanceTimersByTime(25);
      // A digest settles off the microtask queue: a real turn of the event loop.
      await hashCacheKey("turn");
    }
  }

  it("costs one query however many callers arrive, and answers each before the platform gives up", async () => {
    jest.useFakeTimers({ now: START });
    try {
      const sql = fakeAnalyticsSql(() => new Promise<never>(() => undefined));
      const env = environment(sql);
      const waited: number[] = [];
      const calls: Promise<string>[] = [];
      for (let caller = 0; caller < 10; caller += 1) {
        const arrived = Date.now();
        calls.push(
          failureOf(() => getOverview(env, "tenant_1", 30)).then((error) => {
            waited.push(Date.now() - arrived);
            return error.failure;
          }),
        );
        await run(500);
      }
      await run(20_000);

      expect(sql.sql).toHaveLength(1);
      expect(await Promise.all(calls)).toEqual(Array(10).fill("timeout"));
      // The platform drops its request after 10 s, so the refusal and its wait must leave well before.
      expect(Math.max(...waited)).toBeLessThanOrEqual(8_000);
      expect(points).toEqual([signal("temporary")]);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("a permanent failure", () => {
  it("is never served from the last answer, and is not asked again for 60 s", async () => {
    const sql = fakeAnalyticsSql(answer(7));
    const env = environment(sql);
    await getOverview(env, "tenant_1", 30);
    sql.answer = refusing(false);
    pass(61);

    const first = await failureOf(() => getOverview(env, "tenant_1", 30));
    expect([first.failure, first.retryAfter]).toEqual(["permanent", undefined]);
    pass(59);
    expect((await failureOf(() => getOverview(env, "tenant_1", 30))).failure).toBe("permanent");
    expect(sql.sql).toHaveLength(2);

    pass(1);
    await failureOf(() => getOverview(env, "tenant_1", 30));
    expect(sql.sql).toHaveLength(3);
  });
});

describe("the sections", () => {
  it("report the oldest read, the stand-in and when to come back", async () => {
    const sql = fakeAnalyticsSql(() => []);
    const env = environment(sql);
    await getTopPages(env, "tenant_1", 30, 20);
    pass(30);
    const sections = await getDashboardSections(env, "tenant_1", 30, 20);
    expect(sections).toMatchObject({ stale: false, asOf: new Date(START).toISOString() });
    expect(sections.retryable).toBeUndefined();

    // Every statement is refused now; each has its last answer to stand in.
    sql.answer = refusing(true);
    pass(61);
    const later = await getDashboardSections(env, "tenant_1", 30, 20);
    expect(Object.values(later.errors)).toEqual([false, false, false, false, false]);
    expect(later).toMatchObject({ stale: true, asOf: new Date(START).toISOString() });
  });

  it("say when to come back for a temporary failure, and that a permanent one cannot be retried", async () => {
    const temporary = await getDashboardSections(environment(fakeAnalyticsSql(refusing(true))), "tenant_1", 30, 20);
    expect(temporary).toMatchObject({ retryable: true, retryAfter: 30, stale: false });
    expect(temporary.asOf).toBeUndefined();

    stored.clear();
    clearAnalyticsQueryCache();
    const permanent = await getDashboardSections(environment(fakeAnalyticsSql(refusing(false))), "tenant_1", 30, 20);
    expect(permanent.retryable).toBe(false);
    expect(permanent.retryAfter).toBeUndefined();
  });
});

describe("the HTTP answers", () => {
  const get = (env: Env, path: string) =>
    worker.fetch(
      new Request(`https://analytics.example.com/api/${path}?tenant_id=tenant_1`, {
        headers: { Authorization: "Bearer admin-secret" },
      }),
      env,
    );

  it("adds the age to the object answers and leaves the lists as arrays", async () => {
    const env = environment(fakeAnalyticsSql(answer(2)));
    for (const path of ["overview", "sections", "realtime"]) {
      expect(await (await get(env, path)).json()).toMatchObject({ asOf: new Date(START).toISOString(), stale: false });
    }
    for (const path of ["pages", "referrers", "geo", "devices", "events"]) {
      expect(Array.isArray(await (await get(env, path)).json())).toBe(true);
    }
  });

  it("answers 503 with Retry-After for a temporary failure and 502 for a permanent one", async () => {
    for (const path of ["overview", "pages", "realtime"]) {
      stored.clear();
      clearAnalyticsQueryCache();
      const temporary = await get(environment(fakeAnalyticsSql(refusing(true, "SELECT secret"))), path);
      expect(temporary.status).toBe(503);
      expect(temporary.headers.get("Retry-After")).toBe("15");
      expect(temporary.headers.get("Cache-Control")).toBe("no-store");
      expect(await temporary.json()).toEqual({
        error: "Analytics temporarily unavailable",
        retryable: true,
        retryAfter: 15,
      });

      stored.clear();
      clearAnalyticsQueryCache();
      const permanent = await get(environment(fakeAnalyticsSql(refusing(false, "SELECT secret"))), path);
      expect(permanent.status).toBe(502);
      expect(permanent.headers.get("Retry-After")).toBeNull();
      expect(await permanent.json()).toEqual({ error: "Analytics query failed", retryable: false });
    }
  });
});

describe("the analytics-read-failed signal", () => {
  // The alert needs three temporary rows inside its 15-minute lookback, and a lasting failure may be seen by one isolate.
  it("repeats while a temporary failure lasts, often enough for one isolate to raise the alert", async () => {
    const env = environment(fakeAnalyticsSql(refusing(true)));
    const writtenAt: number[] = [];
    for (let second = 0; second < 30 * 60; second += 30) {
      const before = points.length;
      await failureOf(() => getOverview(env, "a", 30));
      if (points.length > before) writtenAt.push(second);
      pass(30);
    }
    for (let end = 15 * 60; end <= 30 * 60; end += 60) {
      expect(writtenAt.filter((at) => at > end - 15 * 60 && at <= end).length).toBeGreaterThanOrEqual(3);
    }
    // A few rows, not one per failure.
    expect(writtenAt.length).toBeLessThanOrEqual(8);
  });

  it("is one row per short temporary episode, in the shape the alert check counts", async () => {
    const sql = fakeAnalyticsSql(refusing(true));
    const env = environment(sql);
    for (const tenant of ["a", "b", "c"]) await failureOf(() => getOverview(env, tenant, 30));
    expect(points).toEqual([signal("temporary")]);

    sql.answer = answer(1);
    await getOverview(env, "d", 30);
    sql.answer = refusing(true);
    await failureOf(() => getOverview(env, "e", 30));
    expect(points).toEqual([signal("temporary"), signal("temporary")]);
  });

  it("is one row for a permanent failure that keeps failing, whatever else succeeds", async () => {
    const sql = fakeAnalyticsSql((statement) => {
      if (statement.includes("'good'")) return answer(1)();
      throw sqlFailure(false);
    });
    const env = environment(sql);
    for (let round = 0; round < 3; round += 1) {
      await failureOf(() => getOverview(env, "broken", 30));
      await getOverview(env, "good", 30);
      pass(61);
    }
    expect(points).toEqual([signal("permanent")]);

    // Quiet for ten minutes: the next one is a new episode.
    pass(10 * 60);
    await failureOf(() => getOverview(env, "broken", 30));
    expect(points).toEqual([signal("permanent"), signal("permanent")]);
  });

  it("is written by both wrangler environments into their tenant dataset", async () => {
    const config = await Bun.file(new URL("../wrangler.jsonc", import.meta.url)).text();
    expect(config).toContain('{ "binding": "TENANT_ANALYTICS", "dataset": "manhali_tenant_analytics_production" }');
    expect(config).toContain('{ "binding": "TENANT_ANALYTICS", "dataset": "manhali_tenant_analytics_sandbox" }');
  });
});
