// A stand-in for the dataset behind ANALYTICS_SQL: it holds raw events and runs a statement itself on SQLite, so
// filters, grouping, order and the row limit behave as written.
import { Database } from "bun:sqlite";

import type { AnalyticsRow } from "./fake-analytics-sql.ts";

export interface RawEvent {
  readonly tenant: string;
  /** An instant: epoch ms or an ISO string. */
  readonly at: number | string;
  readonly type?: "pageview" | "beacon" | "event";
  readonly path?: string;
  readonly visitor?: string;
  readonly country?: string;
  readonly city?: string;
  readonly device?: string;
  readonly referrer?: string;
  readonly source?: string;
  readonly medium?: string;
  readonly campaign?: string;
  readonly name?: string;
  readonly seconds?: number;
}

const BLOBS = Array.from({ length: 12 }, (_, index) => `blob${index + 1}`);

function translated(sql: string): string {
  return sql
    .replace(/events\.analyticsEngine\."(\w+)"/g, '"$1"')
    .replace(/countIf\(([^()]*)\)/g, "SUM(iif($1, 1, 0))")
    .replace(/sumIf\((length\(\w+\)|\w+), ([^()]*)\)/g, "SUM(iif($2, $1, 0))");
}

export function fakeDataset(name = "manhali_analytics") {
  const db = new Database(":memory:");
  db.run(`CREATE TABLE "${name}" (timestamp TEXT, index1 TEXT, ${BLOBS.join(" TEXT, ")} TEXT, double2 REAL)`);
  const insert = db.query(`INSERT INTO "${name}" VALUES (${Array(15).fill("?").join(", ")})`);
  return {
    add(events: readonly RawEvent[]): void {
      db.transaction(() => {
        for (const event of events) {
          insert.run(
            `${new Date(event.at).toISOString().slice(0, 19)}Z`,
            event.tenant,
            event.tenant,
            event.path ?? "/",
            event.visitor ?? "visitor",
            event.country ?? "SA",
            event.city ?? "Riyadh",
            event.device ?? "Desktop",
            event.referrer ?? "",
            event.source ?? "",
            event.medium ?? "",
            event.campaign ?? "",
            event.type ?? "pageview",
            event.name ?? "",
            event.seconds ?? 0,
          );
        }
      })();
    },
    answer: (sql: string): AnalyticsRow[] => db.query(translated(sql)).all() as AnalyticsRow[],
  };
}
