// ─── Rollup Storage (D1) ─────────────────────────────────────────────────────
// Writes are upserts through bound parameters, so a repeated, interrupted or
// overlapping close ends in the same rows. `closed_days` tells a day with no
// visits from a day that was never computed.

export interface DayRow {
  tenantId: string;
  views: number;
  visitors: number;
  timeSum: number;
  timeCount: number;
  breakdowns: string;
}

const ROW_PARAMETERS = 6;
/** With the two shared parameters this stays under D1's 100 per statement. */
const ROWS_PER_STATEMENT = 16;
/** At most 2 MB of breakdowns in one batch. */
const STATEMENTS_PER_BATCH = 4;

function chunks<T>(items: readonly T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, index) =>
    items.slice(index * size, (index + 1) * size),
  );
}

/**
 * `?1` is the day and `?2` when it was computed. The erased check is part of the
 * write itself, so an erasure that races a close cannot lose.
 */
function upsert(rows: number): string {
  const tuples = Array.from({ length: rows }, (_, row) => {
    const first = 3 + row * ROW_PARAMETERS;
    return `(${Array.from({ length: ROW_PARAMETERS }, (_, column) => `?${first + column}`).join(", ")})`;
  }).join(", ");
  return `
    WITH incoming(tenant_id, views, visitors, time_sum, time_count, breakdowns) AS (VALUES ${tuples})
    INSERT INTO day_rollups
      (tenant_id, day, views, visitors, time_sum, time_count, computed_at, refresh_until, breakdowns)
    SELECT tenant_id, ?1, views, visitors, time_sum, time_count, ?2, NULL, breakdowns
    FROM incoming
    WHERE NOT EXISTS (SELECT 1 FROM erased_tenants WHERE erased_tenants.tenant_id = incoming.tenant_id)
    ON CONFLICT (tenant_id, day) DO UPDATE SET
      views = excluded.views,
      visitors = excluded.visitors,
      time_sum = excluded.time_sum,
      time_count = excluded.time_count,
      computed_at = excluded.computed_at,
      refresh_until = NULL,
      breakdowns = excluded.breakdowns
  `;
}

/** From `day` on: the closed days, and how often each day has been tried. */
export async function rollupState(
  db: D1Database,
  day: string,
): Promise<{ closed: Set<string>; tried: Map<string, number> }> {
  const closed = await db.prepare("SELECT day FROM closed_days WHERE day >= ?1").bind(day).all<{ day: string }>();
  const tried = await db
    .prepare("SELECT day, attempts FROM close_attempts WHERE day >= ?1")
    .bind(day)
    .all<{ day: string; attempts: number }>();
  return {
    closed: new Set(closed.results.map((row) => row.day)),
    tried: new Map(tried.results.map((row) => [row.day, row.attempts])),
  };
}

export async function recordAttempt(db: D1Database, day: string, at: number): Promise<void> {
  await db
    .prepare(
      "INSERT INTO close_attempts (day, attempts, attempted_at) VALUES (?1, 1, ?2) ON CONFLICT (day) DO UPDATE SET attempts = attempts + 1, attempted_at = excluded.attempted_at",
    )
    .bind(day, at)
    .run();
}

/** Stores a day's rows, and only then records the day as closed. */
export async function storeDay(db: D1Database, day: string, rows: readonly DayRow[], at: number): Promise<void> {
  const statements = chunks(rows, ROWS_PER_STATEMENT).map((part) =>
    db.prepare(upsert(part.length)).bind(
      day,
      at,
      ...part.flatMap((row) => [
        row.tenantId,
        row.views,
        row.visitors,
        row.timeSum,
        row.timeCount,
        row.breakdowns,
      ]),
    ),
  );
  for (const batch of chunks(statements, STATEMENTS_PER_BATCH)) await db.batch(batch);
  await db
    .prepare("INSERT INTO closed_days (day, closed_at) VALUES (?1, ?2) ON CONFLICT (day) DO NOTHING")
    .bind(day, at)
    .run();
}

/** Drops the days before `firstKeptDay` and the erasure marks set before `marksSince`. */
export async function removeExpired(db: D1Database, firstKeptDay: string, marksSince: number): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM day_rollups WHERE day < ?1").bind(firstKeptDay),
    db.prepare("DELETE FROM closed_days WHERE day < ?1").bind(firstKeptDay),
    db.prepare("DELETE FROM close_attempts WHERE day < ?1").bind(firstKeptDay),
    db.prepare("DELETE FROM erased_tenants WHERE erased_at < ?1").bind(marksSince),
  ]);
}

/**
 * Deletes an academy's days and marks it, in one batch, so no close writes it
 * back from the raw rows that outlive it. Returns the days deleted; asking again
 * only renews the mark.
 */
export async function eraseTenant(db: D1Database, tenantId: string, at: number): Promise<number> {
  const [, deleted] = await db.batch([
    db
      .prepare(
        "INSERT INTO erased_tenants (tenant_id, erased_at) VALUES (?1, ?2) ON CONFLICT (tenant_id) DO UPDATE SET erased_at = excluded.erased_at",
      )
      .bind(tenantId, at),
    db.prepare("DELETE FROM day_rollups WHERE tenant_id = ?1 RETURNING day").bind(tenantId),
  ]);
  return deleted!.results.length;
}
