// A stand-in for the ANALYTICS_SQL binding: it records every statement and answers it with `answer`,
// which a test may replace at any time.

export type AnalyticsRow = Record<string, string | number>;
export type AnalyticsAnswer = (sql: string) => AnalyticsRow[] | Promise<AnalyticsRow[]>;

export interface FakeAnalyticsSql {
  readonly sql: string[];
  answer: AnalyticsAnswer;
  readonly binding: AnalyticsSQLBinding;
}

export function fakeAnalyticsSql(answer: AnalyticsAnswer = () => []): FakeAnalyticsSql {
  const fake: FakeAnalyticsSql = {
    sql: [],
    answer,
    binding: {
      async query({ query }: { query: string }) {
        fake.sql.push(query);
        const data = await fake.answer(query);
        return { data, rows: data.length, statistics: { elapsed: 0, rows_read: 0, bytes_read: 0 } };
      },
    } as unknown as AnalyticsSQLBinding,
  };
  return fake;
}

/** What the binding throws: an error that says whether a retry can help. Its message may echo anything. */
export function sqlFailure(retryable: boolean, message = "query failed"): Error {
  return Object.assign(new Error(message), { retryable });
}

/** An answer that always fails. */
export function refusing(retryable: boolean, message?: string): AnalyticsAnswer {
  return () => Promise.reject(sqlFailure(retryable, message));
}
