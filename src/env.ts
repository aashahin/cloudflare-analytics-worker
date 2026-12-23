// ─── Environment Bindings ────────────────────────────────────────────────────
// Typed Cloudflare env bindings for the analytics worker.

export interface Env {
  // Analytics Engine dataset (defined in wrangler.jsonc)
  ANALYTICS: AnalyticsEngineDataset;

  /** Analytics SQL reads (`analytics` in wrangler.jsonc). Every read fails while it is absent. */
  ANALYTICS_SQL?: AnalyticsSQLBinding;

  /** The environment's tenant analytics dataset, written only for the alert check's signal rows. */
  TENANT_ANALYTICS?: AnalyticsEngineDataset;

  // KV namespace for domain allowlist
  DOMAINS_KV: KVNamespace;

  /** D1 daily rollups (`d1_databases` in wrangler.jsonc), written by the cron. Every tick and erasure fails while it is absent. */
  ROLLUPS_DB?: D1Database;

  /**
   * Workers Rate Limit binding (`ratelimits` in wrangler.jsonc).
   * POST /api/collect is limited to 300 events / 60s per CF-Connecting-IP and
   * Cloudflare location, i.e. 150 complete pageview+beacon lifecycles.
   * Authenticated server-to-server ingest skips this limiter.
   */
  COLLECT_RATE_LIMIT: RateLimit;

  /** Per-location browser quota keyed by site and origin before domain KV reads. */
  SITE_COLLECT_RATE_LIMIT: RateLimit;

  /**
   * Per-location query quota keyed by tenant and a hash of the bearer token,
   * for admin and scoped tokens alike. Also carries a scoped token's own total
   * and the `unauth:{ip}` bucket that throttles failed auth attempts.
   */
  QUERY_RATE_LIMIT: RateLimit;

  /**
   * The admin token's total across every tenant: a runaway guard, far above what
   * one academy's own quota lets through. Falls back to QUERY_RATE_LIMIT when
   * the binding is absent.
   */
  QUERY_RATE_LIMIT_ADMIN?: RateLimit;

  // Secrets (set via `wrangler secret put`)
  AUTH_TOKEN: string;
  /** Temporary overlap while existing callers switch to AUTH_TOKEN. Remove after cutover. */
  AUTH_TOKEN_PREVIOUS?: string;
  /** Unused since reads moved to ANALYTICS_SQL; kept so a previous version can still be rolled back to. */
  CF_API_TOKEN?: string;
  /** Required: salt for the visitor hash. Ingest fails closed while it is unset. */
  FINGERPRINT_SECRET: string;

  // Optional separate token for server-to-server ingestion (falls back to AUTH_TOKEN)
  INGEST_TOKEN?: string;

  // Vars
  ENVIRONMENT: string;
  /** Analytics Engine dataset to read; only the one of ENVIRONMENT is accepted. */
  ANALYTICS_DATASET?: string;

  // Allow collect from sites with no registered domains (set to "true" for setup grace period)
  ALLOW_UNREGISTERED_DOMAINS?: string;
}
