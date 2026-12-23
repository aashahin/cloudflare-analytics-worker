// The operational signals this Worker raises, in the row shape the alert check of `manhali-async` counts
// (apps/backend/src/worker/observability/ops-signal.ts): index `ops`, blobs `signal`, the signal name and the subject,
// `double1` 1. Names only, never a message, a statement or a tenant id.

import type { Env } from "@/env.ts";

export type ReadFailureSubject = "temporary" | "permanent";

/** `yesterday`: it is late, or the rollup failed on its own side. `expiring`: an open day is about to lose its raw rows. */
export type RollupLateSubject = "yesterday" | "expiring";

export function writeReadFailureSignal(env: Env, subject: ReadFailureSubject): void {
  writeSignal(env, "analytics-read-failed", subject);
}

export function writeRollupLateSignal(env: Env, subject: RollupLateSubject): void {
  writeSignal(env, "analytics-rollup-late", subject);
}

function writeSignal(env: Env, signal: string, subject: string): void {
  try {
    env.TENANT_ANALYTICS?.writeDataPoint({
      indexes: ["ops"],
      blobs: ["signal", signal, subject],
      doubles: [1],
    });
  } catch {
    // Analytics Engine is lossy by design; a lost point never reaches the caller.
  }
}
