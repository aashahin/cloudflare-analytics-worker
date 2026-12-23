// ─── Manhali Analytics Worker — Entrypoint ───────────────────────────────────
// Edge-native analytics engine: privacy-first Google Analytics alternative.
//
// Data flow:
//   1. Ingestion: writeDataPoint() → Analytics Engine (90-day retention)
//   2. Live queries: ANALYTICS_SQL binding → Analytics Engine
//   3. History: a cron closes each Riyadh day into D1 (`ROLLUPS_DB`). No answer
//      reads it; an admin route erases one academy's.

import { WorkerEntrypoint } from "cloudflare:workers";

import type { Env } from "@/env.ts";
import { verifyAuth, verifyIngestAuth } from "@/lib/auth.ts";
import {
  badRequest,
  forbidden,
  handleCors,
  methodNotAllowed,
  privateCorsHeaders,
  privateJsonResponse,
  publicCorsHeaders,
  publicJsonResponse,
  unauthorized,
} from "@/lib/cors.ts";
import {
  readForwardedVisitorGeo,
  trackEvents,
  type IngestOptions,
  type VisitorGeo,
} from "@/lib/ingest.ts";
import {
  AnalyticsEngineQueryError,
  getCustomEvents,
  getDashboardSections,
  getDeviceBreakdown,
  getGeoBreakdown,
  getOverview,
  getRealtime,
  getTopPages,
  getTopReferrers,
} from "@/lib/query.ts";
import { runRollupTick } from "@/lib/rollup.ts";
import { EVENT_TYPES } from "@/lib/schema.ts";
import { type CollectPayload, resolveTenant } from "@/lib/tenant.ts";
import {
  extractHostname,
  SAFE_TENANT_ID,
  sanitizePath,
  stripControlCharacters,
} from "@/lib/utils.ts";
import { handleAdminRoutes } from "@/routes/admin.ts";
import { getTrackerHeaders, getTrackerScript } from "@/tracker/script.ts";

const MAX_COLLECT_BODY_BYTES = 65_536;
const MAX_COLLECT_EVENTS = 2;
/**
 * The storefront tracker's same-origin collect path. Its own zone routes
 * (`wrangler.jsonc`) send it straight here, so it never passes the edge layer,
 * the gateway or the tenant proxy.
 */
const FIRST_PARTY_COLLECT_PATH = "/__manhali/analytics/collect";
const QUERY_PATHS = new Set([
  "/api/overview",
  "/api/pages",
  "/api/referrers",
  "/api/geo",
  "/api/devices",
  "/api/realtime",
  "/api/events",
  "/api/sections",
]);
export const QUERY_DAY_BUCKETS = [1, 7, 30, 90] as const;
export const QUERY_LIMIT_BUCKETS = [10, 20, 50, 100] as const;

export function canonicalQueryBucket(
  raw: string | null,
  buckets: readonly number[],
  fallback: number,
): number {
  if (raw === null || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  const integer = Math.trunc(parsed);
  return buckets.find((bucket) => integer <= bucket) ?? buckets.at(-1) ?? fallback;
}

// ─── Worker Export ───────────────────────────────────────────────────────────

export default {
  // ─── HTTP Handler ────────────────────────────────────────────────────────

  async fetch(
    request: Request,
    env: Env,
  ): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method;

    // CORS preflight
    if (method === "OPTIONS") return handleCors(request);

    // ── Public Routes ──────────────────────────────────────────────────────

    // Health check
    if (pathname === "/health") {
      if (method !== "GET" && method !== "HEAD") {
        return methodNotAllowed(publicCorsHeaders(), "GET, HEAD");
      }
      return publicJsonResponse({ status: "ok", service: "manhali-analytics" });
    }

    // Tracker script — parameterized with collect endpoint and optional site ID
    if (pathname === "/tracker.js") {
      if (method !== "GET" && method !== "HEAD") {
        return methodNotAllowed(publicCorsHeaders(), "GET, HEAD");
      }
      const siteId = url.searchParams.get("sid") ?? "";
      const script = getTrackerScript(`${url.origin}/api/collect`, siteId);
      return new Response(script, { headers: getTrackerHeaders() });
    }

    // Event collection (no auth — called by tracker script from browsers)
    if (pathname === "/api/collect") {
      if (method !== "POST") {
        return methodNotAllowed(publicCorsHeaders(), "POST");
      }
      return handleCollect(request, env);
    }

    // First-party collect — the storefront tracker's same-origin POST, sent
    // straight here by this Worker's own zone route (`wrangler.jsonc`) instead
    // of through the edge layer, the gateway and the tenant proxy. Tenant
    // resolution is unchanged: `body.sid` + `Origin`/`Referer` + `DOMAINS_KV`,
    // never the Host (`src/lib/tenant.ts`). Browsers always send `Origin` on a
    // same-origin POST; a client that sends neither `Origin` nor `Referer` gets
    // the 400 the proxy's synthesized Origin used to hide. That is accepted:
    // the tracker is the only client of this path and it is same-origin by
    // construction, and synthesizing an Origin here would accept any spoofed
    // `sid`. The visitor geo is this request's own `cf` (the edge sets it for
    // every visitor), never the relayed `x-manhali-visitor-*` headers — those
    // are trusted only on the service-binding entrypoint.
    //
    // `/__manhali/analytics/tracker.js` is not served here: it is a static file
    // of the tenant Worker's build (a file route answers it).
    if (pathname === FIRST_PARTY_COLLECT_PATH) {
      if (method !== "POST") {
        return methodNotAllowed(publicCorsHeaders(), "POST");
      }
      // The tenant proxy forwarded only its `FORWARDED_HEADERS` allowlist (never Cookie or
      // Authorization), so a beacon never carried a session to this Worker. The direct route
      // keeps that posture structurally: the storefront's session cookies and any credential
      // header are dropped before `handleCollect`, and `allowIngestAuth: false` means
      // server-to-server ingest (skip-limits, trusted `tid`) is unreachable from a storefront
      // origin however the flags are set later.
      const sanitizedHeaders = new Headers(request.headers);
      sanitizedHeaders.delete("Cookie");
      sanitizedHeaders.delete("Authorization");
      const collectRequest = new Request(request.url, {
        method: "POST",
        headers: sanitizedHeaders,
        body: request.body,
        // The beacon body is small and must be re-readable by handleCollect's readLimitedText.
        duplex: "half",
      } as RequestInit);
      // The visitor geo is the edge's own `cf` on this route; a rebuilt Request does not carry
      // it, so it moves over explicitly (the relayed x-manhali-visitor-* headers stay ignored).
      Object.defineProperty(collectRequest, "cf", {
        value: request.cf,
        enumerable: false,
        configurable: true,
      });
      return handleCollect(collectRequest, env, {}, { allowIngestAuth: false });
    }

    // ── Authenticated API Routes ───────────────────────────────────────────

    try {
      const auth = await verifyAuth(request, env);
      if (!auth.authenticated) {
        const limited = await applyFailedAuthRateLimit(request, env);
        if (limited) return limited;
        return unauthorized(request);
      }

      // ── Admin Routes (require the current admin token, not scoped tokens) ──

      if (pathname.startsWith("/api/admin/")) {
        // The previous token is accepted only for the rotation overlap of
        // existing callers. Admin routes mint credentials and persist domain
        // allowlists, so a token on its way out must not reach them: otherwise
        // it could mint a current-signed scoped token that outlives removal.
        if (auth.tenantScope || auth.credential === "previous") {
          return forbidden(request, "Admin access requires the current admin token");
        }
        // Awaited, so a failed write is logged and answered like any other failure.
        return await handleAdminRoutes(request, env, url, method);
      }

      // ── Analytics Query Routes ─────────────────────────────────────────────

      const tenantId = url.searchParams.get("tenant_id");
      if (pathname.startsWith("/api/")) {
        if (!tenantId) {
          return badRequest(request, "Missing tenant_id query parameter");
        }
        // Validate format up front so a malformed ID yields a 400 rather than
        // a thrown 500 from validateTenantId deeper in the query layer.
        if (!SAFE_TENANT_ID.test(tenantId)) {
          return badRequest(request, "Invalid tenant_id format");
        }
      }

      // Enforce tenant scope — scoped tokens can only query their own tenant
      if (auth.tenantScope && tenantId !== auth.tenantScope) {
        return forbidden(request, "Token not authorized for this tenant");
      }

      if (QUERY_PATHS.has(pathname)) {
        if (method !== "GET" && method !== "HEAD") {
          return methodNotAllowed(privateCorsHeaders(request), "GET, HEAD");
        }
        // A scoped token's own total stays under the tight ceiling. The admin
        // token serves every academy, so its total is only a runaway guard.
        const tokenLimiter = auth.tenantScope
          ? env.QUERY_RATE_LIMIT
          : (env.QUERY_RATE_LIMIT_ADMIN ?? env.QUERY_RATE_LIMIT);
        const limited = await applyQueryRateLimit(
          request,
          env,
          tenantId!,
          tokenLimiter,
        );
        if (limited) return limited;
      }

      const days = canonicalQueryBucket(
        url.searchParams.get("days"),
        QUERY_DAY_BUCKETS,
        30,
      );
      const limit = canonicalQueryBucket(
        url.searchParams.get("limit"),
        QUERY_LIMIT_BUCKETS,
        20,
      );

      switch (pathname) {
        case "/api/overview":
          return privateJsonResponse(
            request,
            await getOverview(env, tenantId!, days),
          );

        case "/api/pages":
          return privateJsonResponse(
            request,
            await getTopPages(env, tenantId!, days, limit),
          );

        case "/api/referrers":
          return privateJsonResponse(
            request,
            await getTopReferrers(env, tenantId!, days, limit),
          );

        case "/api/geo":
          return privateJsonResponse(
            request,
            await getGeoBreakdown(env, tenantId!, days),
          );

        case "/api/devices":
          return privateJsonResponse(
            request,
            await getDeviceBreakdown(env, tenantId!, days),
          );

        case "/api/realtime":
          return privateJsonResponse(
            request,
            await getRealtime(env, tenantId!),
          );

        case "/api/events":
          return privateJsonResponse(
            request,
            await getCustomEvents(env, tenantId!, days, limit),
          );

        case "/api/sections":
          return privateJsonResponse(
            request,
            await getDashboardSections(env, tenantId!, days, limit),
          );

        default:
          return privateJsonResponse(request, { error: "Not Found" }, 404);
      }
    } catch (error) {
      logApiError(pathname, error);
      if (error instanceof AnalyticsEngineQueryError) return queryFailureResponse(request, error);
      return privateJsonResponse(
        request,
        {
          error: "Internal server error",
          ...(env.ENVIRONMENT === "development" && {
            message: error instanceof Error ? error.message : "Unknown error",
          }),
        },
        500,
      );
    }
  },

  // ─── Cron Handler ────────────────────────────────────────────────────────

  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    await runRollupTick(env);
  },
};

/**
 * Service-binding-only entrypoint for the tenant storefront's first-party
 * collect proxy (`"entrypoint": "TenantIngestEntrypoint"` on its binding).
 *
 * A named entrypoint has no public route, so reaching it proves the caller is
 * a Worker bound to it. That is the only reason the forwarded visitor geo is
 * trusted here: the proxied request carries no `cf` of its own. The caller must
 * also forward `CF-Connecting-IP`: without it every visitor would collapse into
 * one fingerprint and one shared "unknown" quota bucket, so a request missing
 * it is rejected instead of silently corrupting unique-visitor counts. Nothing
 * else is widened — tenant resolution, the domain allowlist and rate limits
 * apply exactly as on the public endpoint, and only POST /api/collect is served.
 */
export class TenantIngestEntrypoint extends WorkerEntrypoint<Env> {
  override async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname !== "/api/collect" || request.method !== "POST") {
      return publicJsonResponse({ error: "Not Found" }, 404);
    }
    const visitorIp = request.headers.get("CF-Connecting-IP")?.trim();
    if (!visitorIp && this.env.ENVIRONMENT !== "development") {
      console.error(
        JSON.stringify({
          event: "ingest_contract_violation",
          missing: "cf-connecting-ip",
          environment: this.env.ENVIRONMENT,
        }),
      );
      return publicJsonResponse({ error: "Missing forwarded visitor IP" }, 400);
    }
    return handleCollect(request, this.env, readForwardedVisitorGeo(request));
  }
}

/**
 * A refused query: 503 with the wait while it can clear on its own, 502 when it
 * fails the same way again. The body carries the classification only.
 */
function queryFailureResponse(request: Request, error: AnalyticsEngineQueryError): Response {
  if (error.failure === "permanent") {
    return privateJsonResponse(request, { error: "Analytics query failed", retryable: false }, 502);
  }
  // Every temporary refusal that leaves the reader carries its wait.
  const retryAfter = error.retryAfter ?? 1;
  const response = privateJsonResponse(
    request,
    { error: "Analytics temporarily unavailable", retryable: true, retryAfter },
    503,
  );
  response.headers.set("Retry-After", String(retryAfter));
  return response;
}

function logApiError(pathname: string, error: unknown): void {
  const common = {
    event: "analytics_api_request_failed",
    path: pathname,
    errorName: error instanceof Error ? error.name : "UnknownError",
  };

  if (error instanceof AnalyticsEngineQueryError) {
    console.error(
      JSON.stringify({
        ...common,
        upstream: "analytics_sql_binding",
        failure: error.failure,
      }),
    );
    return;
  }

  console.error(
    JSON.stringify({
      ...common,
      error:
        error instanceof Error
          ? error.message.slice(0, 512)
          : String(error).slice(0, 512),
    }),
  );
}

// ─── Collect Handler ─────────────────────────────────────────────────────────

async function handleCollect(
  request: Request,
  env: Env,
  forwardedGeo: VisitorGeo = {},
  options: { allowIngestAuth?: boolean } = {},
): Promise<Response> {
  // Authenticated server-to-server ingest skips the public collect limiter.
  // The public first-party route passes `allowIngestAuth: false`, so the header
  // is ignored there and every request is charged like a browser beacon.
  const ingestAuthenticated =
    options.allowIngestAuth === false
      ? false
      : await verifyIngestAuth(request, env);
  let consumedIpQuotaUnits = 0;
  if (!ingestAuthenticated) {
    // Charge malformed/oversized unauthenticated requests before reading their
    // body. A valid two-event batch consumes its second unit after parsing.
    const limited = await applyCollectRateLimit(request, env, 1);
    if (limited) return limited;
    consumedIpQuotaUnits = 1;
  }

  // Guard against oversized payloads (64 KB limit for analytics)
  let rawText: string;
  try {
    rawText = await readLimitedText(request, MAX_COLLECT_BODY_BYTES);
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      return publicJsonResponse({ error: "Payload too large" }, 413);
    }
    return publicJsonResponse({ error: "Failed to read body" }, 400);
  }

  let events: CollectPayload[];
  try {
    events = parseCollectPayloads(rawText);
  } catch (error) {
    return publicJsonResponse(
      { error: error instanceof Error ? error.message : "Invalid payload" },
      400,
    );
  }

  const firstEvent = events[0]!;
  const serverToServer = Boolean(
    ingestAuthenticated &&
      firstEvent.tid &&
      SAFE_TENANT_ID.test(firstEvent.tid),
  );
  // A valid token by itself is not a server-to-server event. Malformed or
  // browser-shaped payloads still consume the public quotas so they cannot use
  // an Authorization header to bypass the KV/ingest cost controls.
  if (!serverToServer && events.length > consumedIpQuotaUnits) {
    const limited = await applyCollectRateLimit(
      request,
      env,
      events.length - consumedIpQuotaUnits,
    );
    if (limited) return limited;
  }
  if (!serverToServer) {
    const limited = await applySiteCollectRateLimit(
      request,
      env,
      firstEvent.sid,
      events.length,
    );
    if (limited) return limited;
  }

  // resolveTenant reads KV (which can fail transiently) and trackEvents runs the
  // hash + write; wrap both so a throw returns a CORS-bearing 500 rather than
  // escaping fetch() as a bare 500 with no Access-Control-Allow-Origin header.
  try {
    // ─── Tenant Resolution ─────────────────────────────────────────────────
    const { tenantId, error, isServerToServer } = await resolveTenant(
      request,
      env,
      firstEvent,
      { ingestAuthenticated },
    );
    if (!tenantId) {
      return publicJsonResponse(
        { error: error ?? "Cannot determine tenant" },
        400,
      );
    }

    await trackEvents(
      request,
      env,
      events.map((event) =>
        buildCollectEvent({ event, tenantId, isServerToServer }),
      ),
      { forwardedGeo, serverToServer: isServerToServer },
    );

    // 204 No Content — minimal response for tracker
    return new Response(null, { status: 204, headers: publicCorsHeaders() });
  } catch (error) {
    logApiError("/api/collect", error);
    return publicJsonResponse({ error: "Internal server error" }, 500);
  }
}

/** Strip control characters, then bound a caller-supplied text field. */
function cleanText(value: string | undefined, maxLength: number): string {
  return stripControlCharacters(value ?? "").slice(0, maxLength);
}

function buildCollectEvent({
  event,
  tenantId,
  isServerToServer,
}: {
  event: CollectPayload,
  tenantId: string,
  isServerToServer: boolean,
}): IngestOptions {
  const eventType =
    event.t === "beacon"
      ? EVENT_TYPES.BEACON
      : event.t === "event"
        ? EVENT_TYPES.EVENT
        : EVENT_TYPES.PAGEVIEW;
  const countryOverride =
    isServerToServer && event.co && /^[A-Z]{2}$/.test(event.co)
      ? event.co
      : undefined;

  return {
    tenantId,
    pagePath: sanitizePath(event.p),
    eventType,
    eventName: (event.en ?? "").replace(/[^a-zA-Z0-9_\-. ]/g, "").slice(0, 100),
    timeOnPage: Math.max(0, Math.min(event.d ?? 0, 3600)),
    referrer: event.r ?? "",
    utmSource: cleanText(event.us, 200),
    utmMedium: cleanText(event.um, 200),
    utmCampaign: cleanText(event.uc, 200),
    countryOverride,
    cityOverride: isServerToServer
      ? cleanText(event.ci, 100) || undefined
      : undefined,
  };
}

async function applyCollectRateLimit(
  request: Request,
  env: Env,
  units: number,
): Promise<Response | null> {
  const limiter = env.COLLECT_RATE_LIMIT;
  if (!limiter || typeof limiter.limit !== "function") {
    if (env.ENVIRONMENT === "development") {
      console.warn(
        JSON.stringify({
          event: "collect_rate_limit_unavailable",
          environment: env.ENVIRONMENT,
        }),
      );
      return null;
    }
    console.error(
      JSON.stringify({
        event: "collect_rate_limit_unavailable",
        environment: env.ENVIRONMENT,
      }),
    );
    return publicJsonResponse(
      { error: "Analytics temporarily unavailable" },
      503,
    );
  }

  try {
    // Deployed requests always carry CF-Connecting-IP; the sentinel covers
    // local runs and keeps the key space bounded.
    const ip = request.headers.get("CF-Connecting-IP")?.trim() || "unknown";
    for (let index = 0; index < units; index += 1) {
      const { success } = await limiter.limit({ key: ip });
      if (!success) {
        logRateLimitTrip("ip");
        return publicJsonResponse({ error: "Too many requests" }, 429);
      }
    }
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "collect_rate_limit_failed",
        environment: env.ENVIRONMENT,
        error: error instanceof Error ? error.message.slice(0, 200) : "unknown",
      }),
    );
    if (env.ENVIRONMENT !== "development") {
      return publicJsonResponse(
        { error: "Analytics temporarily unavailable" },
        503,
      );
    }
  }
  return null;
}

async function applySiteCollectRateLimit(
  request: Request,
  env: Env,
  siteId: string | undefined,
  units: number,
): Promise<Response | null> {
  const normalizedSiteId =
    siteId && SAFE_TENANT_ID.test(siteId) ? siteId : "invalid";
  const origin =
    extractHostname(request.headers.get("Origin")) ??
    extractHostname(request.headers.get("Referer")) ??
    "unknown";
  const limited = await applyPublicRateLimit(
    env.SITE_COLLECT_RATE_LIMIT,
    [`site:${normalizedSiteId}`, `origin:${origin.toLowerCase()}`],
    env,
    "site_collect_rate_limit",
    units,
  );
  if (limited?.status === 429) logRateLimitTrip("site");
  return limited;
}

/**
 * Each academy has its own quota per token. It is charged first, so requests it
 * refuses never use up the token-wide bucket the other academies share.
 */
async function applyQueryRateLimit(
  request: Request,
  env: Env,
  tenantId: string,
  tokenLimiter: RateLimit | undefined,
): Promise<Response | null> {
  const authorization = request.headers.get("Authorization") ?? "";
  const tokenSubject = authorization.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length).trim()
    : authorization.trim();
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(tokenSubject),
  );
  const tokenHash = Array.from(new Uint8Array(digest).slice(0, 16), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  const tenantLimiter = env.QUERY_RATE_LIMIT;
  if (typeof tenantLimiter?.limit !== "function" || typeof tokenLimiter?.limit !== "function") {
    return rateLimitUnavailable(request, env, "query_rate_limit");
  }

  try {
    const own = await tenantLimiter.limit({ key: `tenant:${tenantId}:token:${tokenHash}` });
    const allowed =
      own.success && (await tokenLimiter.limit({ key: `token:${tokenHash}` })).success;
    if (!allowed) {
      return privateJsonResponse(request, { error: "Too many requests" }, 429);
    }
  } catch (error) {
    logRateLimitFailure(env, "query_rate_limit", error);
    if (env.ENVIRONMENT !== "development") {
      return privateJsonResponse(
        request,
        { error: "Analytics temporarily unavailable" },
        503,
      );
    }
  }
  return null;
}

/**
 * Bound failed authentication attempts. They share the query limiter namespace
 * under an `unauth:` key so token guessing cannot run unbounded. The bucket is
 * charged only *after* verification fails, so an attacker cannot lock visitors
 * behind a shared/NAT IP out of their own valid tokens. Best-effort by design:
 * a missing or failing binding still returns the usual 401 rather than turning
 * an unrelated limiter outage into 503s for every anonymous caller.
 */
async function applyFailedAuthRateLimit(
  request: Request,
  env: Env,
): Promise<Response | null> {
  const limiter = env.QUERY_RATE_LIMIT;
  if (!limiter || typeof limiter.limit !== "function") return null;

  try {
    const ip = request.headers.get("CF-Connecting-IP")?.trim() || "unknown";
    const { success } = await limiter.limit({ key: `unauth:${ip}` });
    if (!success) {
      return privateJsonResponse(request, { error: "Too many requests" }, 429);
    }
  } catch (error) {
    logRateLimitFailure(env, "failed_auth_rate_limit", error);
  }
  return null;
}

async function applyPublicRateLimit(
  limiter: RateLimit | undefined,
  keys: readonly string[],
  env: Env,
  event: string,
  units = 1,
): Promise<Response | null> {
  if (!limiter || typeof limiter.limit !== "function") {
    return rateLimitUnavailable(undefined, env, event);
  }

  try {
    for (let index = 0; index < units; index += 1) {
      const results = await Promise.all(
        keys.map((key) => limiter.limit({ key })),
      );
      if (results.some(({ success }) => !success)) {
        return publicJsonResponse({ error: "Too many requests" }, 429);
      }
    }
  } catch (error) {
    logRateLimitFailure(env, event, error);
    if (env.ENVIRONMENT !== "development") {
      return publicJsonResponse(
        { error: "Analytics temporarily unavailable" },
        503,
      );
    }
  }
  return null;
}

function rateLimitUnavailable(
  request: Request | undefined,
  env: Env,
  event: string,
): Response | null {
  const payload = { event: `${event}_unavailable`, environment: env.ENVIRONMENT };
  if (env.ENVIRONMENT === "development") {
    console.warn(JSON.stringify(payload));
    return null;
  }
  console.error(JSON.stringify(payload));
  return request
    ? privateJsonResponse(
        request,
        { error: "Analytics temporarily unavailable" },
        503,
      )
    : publicJsonResponse({ error: "Analytics temporarily unavailable" }, 503);
}

function logRateLimitFailure(env: Env, event: string, error: unknown): void {
  console.error(
    JSON.stringify({
      event: `${event}_failed`,
      environment: env.ENVIRONMENT,
      error: error instanceof Error ? error.message.slice(0, 200) : "unknown",
    }),
  );
}

// Rejected collect requests are cheap to generate, so a trip is logged at most
// once a minute per scope instead of once per request: the signal stays visible
// without letting an attacker amplify the log budget.
const RATE_LIMIT_LOG_INTERVAL_MS = 60_000;
const lastRateLimitTripAt = new Map<string, number>();

function logRateLimitTrip(scope: "ip" | "site"): void {
  const now = Date.now();
  const last = lastRateLimitTripAt.get(scope) ?? 0;
  if (now - last < RATE_LIMIT_LOG_INTERVAL_MS) return;
  lastRateLimitTripAt.set(scope, now);
  console.warn(JSON.stringify({ event: "rate_limit_tripped", scope }));
}

class PayloadTooLargeError extends Error {}

async function readLimitedText(request: Request, maxBytes: number): Promise<string> {
  const contentLength = request.headers.get("Content-Length");
  if (contentLength) {
    const parsedLength = Number(contentLength);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      throw new PayloadTooLargeError("Payload too large");
    }
  }

  if (!request.body) return "";

  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let bytesRead = 0;
  let text = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytesRead += value.byteLength;
    if (bytesRead > maxBytes) {
      await reader.cancel();
      throw new PayloadTooLargeError("Payload too large");
    }
    text += decoder.decode(value, { stream: true });
  }

  text += decoder.decode();
  return text;
}

function parseCollectPayloads(rawText: string): CollectPayload[] {
  let raw: unknown;
  try {
    raw = JSON.parse(rawText);
  } catch {
    throw new Error("Invalid JSON");
  }

  if (!isRecord(raw)) {
    throw new Error("Invalid JSON body");
  }

  const rawEvents = Array.isArray(raw.events) ? raw.events : [raw];
  if (rawEvents.length === 0 || rawEvents.length > MAX_COLLECT_EVENTS) {
    throw new Error("Collect batch must contain one or two events");
  }

  const events = rawEvents.map(parseCollectPayload);
  const firstEvent = events[0]!;
  if (
    events.some(
      (event) => event.sid !== firstEvent.sid || event.tid !== firstEvent.tid,
    )
  ) {
    throw new Error("Collect batch events must share tenant identity");
  }
  return events;
}

function parseCollectPayload(raw: unknown): CollectPayload {
  if (!isRecord(raw)) {
    throw new Error("Invalid collect event");
  }

  if (!isEventType(raw.t)) {
    throw new Error("Invalid or missing t (type)");
  }

  if (typeof raw.p !== "string" || raw.p.length === 0) {
    throw new Error("Missing required field: p (path)");
  }

  const duration =
    typeof raw.d === "number" && Number.isFinite(raw.d) ? raw.d : undefined;

  return {
    t: raw.t,
    p: raw.p,
    r: stringOrUndefined(raw.r),
    d: duration,
    tid: stringOrUndefined(raw.tid),
    sid: stringOrUndefined(raw.sid),
    en: stringOrUndefined(raw.en),
    us: stringOrUndefined(raw.us),
    um: stringOrUndefined(raw.um),
    uc: stringOrUndefined(raw.uc),
    co: stringOrUndefined(raw.co),
    ci: stringOrUndefined(raw.ci),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function isEventType(value: unknown): value is CollectPayload["t"] {
  return (
    value === EVENT_TYPES.PAGEVIEW ||
    value === EVENT_TYPES.BEACON ||
    value === EVENT_TYPES.EVENT
  );
}
