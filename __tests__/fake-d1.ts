// A D1 stand-in over bun:sqlite running the real migration: prepare, bind, all, run, and a batch that is one
// transaction. It refuses what D1 refuses, more than 100 bound parameters in a statement.
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";

const MIGRATION = readFileSync(new URL("../migrations/0001_day_rollups.sql", import.meta.url), "utf8");

export function fakeD1() {
  const db = new Database(":memory:");
  db.exec(MIGRATION);
  const fake = {
    db,
    /** Batches asked for so far. */
    batches: 0,
    /** Set by a test: a statement it matches fails as D1 would. */
    fail: undefined as ((sql: string, batch: number) => boolean) | undefined,
    rows: <T = Record<string, unknown>>(sql: string): T[] => db.query(sql).all() as T[],
    binding: undefined as unknown as D1Database,
  };
  const statement = (sql: string, args: unknown[] = []) => {
    const execute = () => {
      if (fake.fail?.(sql, fake.batches)) throw new Error("D1_ERROR: storage failed");
      return db.query(sql).all(...(args as string[]));
    };
    return {
      execute,
      bind: (...values: unknown[]) => {
        if (values.length > 100) throw new Error("D1_ERROR: too many SQL variables");
        return statement(sql, values);
      },
      all: async () => ({ success: true, results: execute() }),
      run: async () => ({ success: true, results: execute() }),
    };
  };
  fake.binding = {
    prepare: (sql: string) => statement(sql),
    async batch(statements: ReturnType<typeof statement>[]) {
      fake.batches += 1;
      return db.transaction(() => statements.map((item) => ({ success: true, results: item.execute() })))();
    },
  } as unknown as D1Database;
  return fake;
}
