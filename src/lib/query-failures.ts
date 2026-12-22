// ─── Refused Queries ─────────────────────────────────────────────────────────
// What the isolate remembers about a failing source, so that it is not
// hammered: a block per statement (shared through the colo cache), a breaker
// over all statements, and one operational signal per failure episode, repeated
// while a temporary one lasts.
//
// Only settled values live here: no request ever awaits another's promise.

import type { Env } from "@/env.ts";
import { writeReadFailureSignal } from "@/lib/ops-signal.ts";
import { cacheDelete, cacheGet, cachePut } from "@/lib/query-cache.ts";

/** Why a query failed. `temporary` and `timeout` can clear on their own; `permanent` fails the same way again. */
export type AnalyticsFailure = "temporary" | "timeout" | "permanent";

/**
 * A failed Analytics SQL query, as a classification only: the provider's message
 * may echo SQL or tenant data, so nothing of it is kept.
 */
export class AnalyticsEngineQueryError extends Error {
  readonly failure: AnalyticsFailure;
  /** Seconds before the query is tried again; absent for a permanent failure. */
  readonly retryAfter: number | undefined;

  constructor(failure: AnalyticsFailure, reason?: string, retryAfter?: number) {
    super(reason ?? `Analytics Engine query failed (${failure})`);
    this.name = "AnalyticsEngineQueryError";
    this.failure = failure;
    this.retryAfter = retryAfter;
  }
}

export interface FailureBlock {
  readonly failure: AnalyticsFailure;
  /** Temporary failures in a row. */
  readonly strikes: number;
  /** Until when (epoch ms) the statement is not queried. */
  readonly until: number;
}

const TEMPORARY_BLOCK_SECONDS = [15, 30, 60, 120] as const;
const PERMANENT_BLOCK_SECONDS = 60;
/** How long after its block a failure still counts towards the next, longer one. */
const STRIKE_MEMORY_SECONDS = 10 * 60;
const MAX_BLOCKS = 200;

const BREAKER_FAILURES = 5;
const BREAKER_WINDOW_MS = 60_000;
const BREAKER_OPEN_MS = 30_000;

/**
 * A temporary episode still failing is signalled again after this long: the
 * platform's alert needs three rows inside 15 minutes, and a lasting failure may
 * be seen by a single isolate.
 */
const TEMPORARY_SIGNAL_EVERY_MS = 4 * 60_000;

/** A permanent failure that stays quiet this long starts a new episode when it returns. */
const PERMANENT_EPISODE_QUIET_MS = 10 * 60_000;

const blocks = new Map<string, FailureBlock>();
/** When the temporary failures since the last success happened. */
let recentFailures: number[] = [];
let breakerOpenUntil = 0;
/** When the running temporary episode was last signalled; never, outside one. */
let temporarySignalledAt = Number.NEGATIVE_INFINITY;
let permanentFailedAt = Number.NEGATIVE_INFINITY;

const cacheKey = (key: string): string => `failed-${key}`;

/** The newest thing known about a statement, blocking or not; the colo's copy is asked once the isolate's has run out. */
export async function lookupFailure(key: string): Promise<FailureBlock | undefined> {
  let block = blocks.get(key);
  if (block === undefined || block.until <= Date.now()) {
    const shared = await cacheGet<FailureBlock>(cacheKey(key));
    if (shared !== undefined && (block === undefined || shared.until > block.until)) block = shared;
  }
  if (block !== undefined && Date.now() >= block.until + STRIKE_MEMORY_SECONDS * 1000) return undefined;
  return block;
}

/** Until when the breaker stops every query; 0 while it is closed. */
export function breakerUntil(): number {
  return breakerOpenUntil > Date.now() ? breakerOpenUntil : 0;
}

export function retryAfterSeconds(until: number): number {
  return Math.max(1, Math.ceil((Math.max(until, breakerOpenUntil) - Date.now()) / 1000));
}

/** A missing setup fails without a query, so there is nothing to remember, only to report. */
export function signalPermanentFailure(env: Env): void {
  const now = Date.now();
  if (now - permanentFailedAt > PERMANENT_EPISODE_QUIET_MS) writeReadFailureSignal(env, "permanent");
  permanentFailedAt = now;
}

export async function recordFailure(
  env: Env,
  key: string,
  failure: AnalyticsFailure,
  previous: FailureBlock | undefined,
): Promise<FailureBlock> {
  const now = Date.now();
  const permanent = failure === "permanent";
  const strikes = permanent ? 0 : (previous?.strikes ?? 0) + 1;
  const seconds = permanent
    ? PERMANENT_BLOCK_SECONDS
    : TEMPORARY_BLOCK_SECONDS[Math.min(strikes, TEMPORARY_BLOCK_SECONDS.length) - 1]!;
  const block: FailureBlock = { failure, strikes, until: now + seconds * 1000 };

  blocks.delete(key);
  if (blocks.size >= MAX_BLOCKS) blocks.delete(blocks.keys().next().value!);
  blocks.set(key, block);

  if (permanent) {
    signalPermanentFailure(env);
  } else {
    recentFailures = [...recentFailures.filter((at) => now - at < BREAKER_WINDOW_MS), now];
    if (recentFailures.length >= BREAKER_FAILURES) {
      breakerOpenUntil = now + BREAKER_OPEN_MS;
      recentFailures = [];
    }
    if (now - temporarySignalledAt >= TEMPORARY_SIGNAL_EVERY_MS) {
      temporarySignalledAt = now;
      writeReadFailureSignal(env, "temporary");
    }
  }

  await cachePut(cacheKey(key), block, permanent ? seconds : seconds + STRIKE_MEMORY_SECONDS);
  return block;
}

/** The source answered: the statement starts over, the breaker closes and a temporary episode ends. */
export async function recordSuccess(key: string, previous: FailureBlock | undefined): Promise<void> {
  recentFailures = [];
  breakerOpenUntil = 0;
  temporarySignalledAt = Number.NEGATIVE_INFINITY;
  blocks.delete(key);
  if (previous !== undefined) await cacheDelete(cacheKey(key));
}

/** Drops the isolate's memory; the colo's blocks expire on their own. */
export function clearFailureMemory(): void {
  blocks.clear();
  recentFailures = [];
  breakerOpenUntil = 0;
  temporarySignalledAt = Number.NEGATIVE_INFINITY;
  permanentFailedAt = Number.NEGATIVE_INFINITY;
}
