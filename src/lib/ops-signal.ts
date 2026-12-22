// The one operational signal this Worker raises, in the row shape the alert check of `manhali-async` counts
// (apps/backend/src/worker/observability/ops-signal.ts): index `ops`, blobs `signal`, the signal name and the subject,
// `double1` 1. Names only, never a message, a statement or a tenant id.

import type { Env } from "@/env.ts";

export type ReadFailureSubject = "temporary" | "permanent";

export function writeReadFailureSignal(env: Env, subject: ReadFailureSubject): void {
  try {
    env.TENANT_ANALYTICS?.writeDataPoint({
      indexes: ["ops"],
      blobs: ["signal", "analytics-read-failed", subject],
      doubles: [1],
    });
  } catch {
    // Analytics Engine is lossy by design; a lost point never reaches the caller.
  }
}
