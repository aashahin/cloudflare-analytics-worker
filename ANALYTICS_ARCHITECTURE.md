# Analytics Architecture & Data Flow

This document describes the runtime architecture, ingestion flow, auth model, and storage layout of the Manhali Analytics Worker.

## Overview

The worker has five responsibilities:

1. **Serve the tracker** from `GET /tracker.js?sid=...`
2. **Ingest events** from browsers and server-to-server callers at `POST /api/collect`
3. **Query Analytics Engine** for dashboard endpoints under `/api/*`
4. **Manage tenant access** with domain allowlists and tenant-scoped tokens under `/api/admin/*`
5. **Keep daily history**: a cron closes each day into D1 ("Daily Rollup" below)

The storage model is intentionally small:

- **Cloudflare Analytics Engine**: the event store, and the only source any answer is read from
- **Cloudflare D1** (`ROLLUPS_DB`): daily history, written by the cron and not yet read
- **Cloudflare KV**: per-tenant domain allowlist for browser-origin validation

---

## End-to-End Data Flow

### Browser tracking

1. A tenant page loads `<script src="/tracker.js?sid=TENANT_ID" defer></script>`.
2. The worker returns a parameterized tracker script with the collect endpoint and the embedded site ID.
3. The tracker sends `POST /api/collect` for:

- initial pageviews
- SPA route changes
- custom events via `window.manhali.track(name)`
- time-on-page beacons on `visibilitychange` and `pagehide`

4. The worker validates payload size and JSON, resolves the tenant, filters bots, builds request metadata, then writes to Analytics Engine.

### Server-to-server tracking

1. A trusted backend sends `POST /api/collect` with `tid` and `Authorization: Bearer ...`.
2. The worker verifies the token using `INGEST_TOKEN` when present, otherwise `AUTH_TOKEN`.
3. The worker trusts `tid` after format validation and may accept geo overrides through `co` and `ci`.
4. The event is normalized and written to Analytics Engine like a browser event.

### Dashboard querying

1. The platform calls `GET /api/*?tenant_id=...` with a Bearer token.
2. The worker verifies either:

- the admin `AUTH_TOKEN`, or
- a tenant-scoped HMAC token minted by `/api/admin/token`

3. The worker queries Analytics Engine through the `ANALYTICS_SQL` binding (no API token).
4. Query responses are returned as JSON with private CORS headers.

### Admin operations

1. Admin callers use the admin `AUTH_TOKEN`.
2. `/api/admin/domains` reads or updates the KV allowlist.
3. `/api/admin/token` mints a tenant-scoped HMAC token without storing anything in KV.
4. `/api/admin/rollups` erases a deleted academy's daily history from D1.

---

## Runtime Surface

### Public routes

- `GET /health`
- `GET /tracker.js?sid=SITE_ID`
- `POST /api/collect`

### Authenticated query routes

- `GET /api/overview`
- `GET /api/pages`
- `GET /api/referrers`
- `GET /api/geo`
- `GET /api/devices`
- `GET /api/realtime`
- `GET /api/events`
- `GET /api/sections`

All query routes require `tenant_id`; `/api/realtime` takes no other filter.

### Admin routes

- `GET /api/admin/domains?tenant_id=...`
- `POST /api/admin/domains?tenant_id=...`
- `DELETE /api/admin/domains?tenant_id=...`
- `POST /api/admin/token`
- `DELETE /api/admin/rollups?tenant_id=...`

Scoped tenant tokens are allowed on query routes and rejected on admin routes.

---

## Analytics Engine Schema

### Blob slots

| Slot     | Field          | Description                                                           |
| -------- | -------------- | --------------------------------------------------------------------- |
| `blob1`  | `tenant_id`    | Tenant identifier and AE index                                        |
| `blob2`  | `page_path`    | Sanitized URL path                                                    |
| `blob3`  | `visitor_hash` | Tenant-scoped, daily-rotating privacy-safe visitor hash               |
| `blob4`  | `country`      | Cloudflare country, optionally overridden for server-to-server ingest |
| `blob5`  | `city`         | Cloudflare city, optionally overridden for server-to-server ingest    |
| `blob6`  | `device_type`  | `Desktop`, `Mobile`, or `Tablet`                                      |
| `blob7`  | `referrer`     | Cleaned external referrer hostname                                    |
| `blob8`  | `utm_source`   | UTM source                                                            |
| `blob9`  | `utm_medium`   | UTM medium                                                            |
| `blob10` | `utm_campaign` | UTM campaign                                                          |
| `blob11` | `event_type`   | `pageview`, `beacon`, or `event`                                      |
| `blob12` | `event_name`   | Custom event name                                                     |

### Double slots

| Slot      | Field          | Description                            |
| --------- | -------------- | -------------------------------------- |
| `double1` | `page_view`    | `1` for pageview events, `0` otherwise |
| `double2` | `time_on_page` | Beacon duration in seconds             |

### Reading through the SQL binding

Reads use the `ANALYTICS_SQL` binding (`"analytics": { "binding": "ANALYTICS_SQL" }` in `wrangler.jsonc`). It has no
local simulation, so `bun run dev` uses `--env sandbox` and queries the remote sandbox dataset. The binding can read
every dataset in the account: `src/lib/query.ts` accepts only the dataset of the current `ENVIRONMENT`
(`manhali_analytics` in production, `manhali_analytics_sandbox` otherwise) and refuses any other `ANALYTICS_DATASET`.

The dialect differs from the old SQL API:

- The source is `events.analyticsEngine."<dataset>"`.
- `COUNT(*)`, `SUM`, `AVG`, `countIf` and `sumIf` are sample-weighted by the engine; there is no `_sample_interval`
  column. `COUNT(DISTINCT ...)` cannot be weighted.
- Every statement needs a lower `timestamp` bound: `NOW() - INTERVAL 'n' DAY` or an ISO literal such as
  `'2026-11-25T00:00:00Z'`. `toDateTime()` is rejected in a time filter.
- `ORDER BY` and `GROUP BY` name real columns (`blob1`), not the alias of a plain column. Ordering by an aggregate
  alias works.

Tenant ids are written into the statement as quoted literals, never bound `params`: the caches key on the statement
text.

---

## Tenant Resolution

The collect endpoint resolves tenants in this order:

1. **Trusted server-to-server**

- Requires `body.tid`
- Requires valid Bearer auth via `INGEST_TOKEN` or `AUTH_TOKEN`

2. **Browser tracker request**

- Uses `body.sid`
- Validates site ID format before any KV lookup
- In production, checks the request `Origin` or `Referer` hostname against `domains:{siteId}` in KV

3. **Development fallback**

- When `ENVIRONMENT=development`, the origin hostname becomes the tenant ID

### Domain allowlist behavior

KV values are stored as JSON arrays:

```text
domains:tenant_123 -> ["example.com", "www.example.com"]
```

The worker keeps successful lookups in a 256-entry LRU for five minutes per
isolate. Missing/malformed entries use a separate 64-entry, 30-second negative
LRU, so random valid unknown site IDs cannot evict known tenants. KV edge-cache
TTL is 60 seconds. The site/origin limiter is checked before this lookup.

If a production site has no registered domains:

- default behavior: reject browser collect requests
- optional grace period: allow requests only when `ALLOW_UNREGISTERED_DOMAINS="true"`

An allowlist that exists but is empty (`[]`) is an **explicit deny-all** (rejected
with "This site has no allowed origins"): the grace flag only applies to tenants
with no KV entry at all. Removing a tenant's last domain therefore keeps the site
closed instead of silently re-opening it to the grace period.

Admin mutations call `invalidateDomainCache`, but that only clears the cache on
the single isolate that served the admin request. Other warm isolates across the
edge keep their cached allowlist until their own five-minute TTL expires, so
domain adds and removals are **eventually consistent within ~5 minutes**, not
globally immediate. This matters most on removal: a de-authorized origin can keep
being accepted on other warm isolates for up to the TTL window. Lower
`DOMAIN_CACHE_TTL_MS` if a shorter propagation window is required.

KV has no compare-and-swap, and Cloudflare documents that a write is only
*usually* immediately visible — even in the location that made it — so the admin
API chains domain writes per tenant within an isolate, preventing concurrent adds
or removes from losing each other's update. A cross-location race (two admins in
different locations, or an admin edit racing the backend sync that also writes
this key) can still drop an update; if that ever needs stronger guarantees, route
these writes through a Durable Object, as Cloudflare's KV consistency guidance
recommends.

---

## Authentication Model

### Admin token

- Stored in `AUTH_TOKEN`
- Grants access to all query routes and all admin routes
- Also acts as the signing secret for tenant-scoped HMAC tokens

### Tenant-scoped query token

- Minted by `POST /api/admin/token`
- Format: `scoped:{tenant_id}:{expiry_unix}:{hmac}`
- Verified cryptographically in the worker
- Can only query its own tenant
- Cannot call `/api/admin/*`

### Server-to-server ingest token

- Uses `INGEST_TOKEN` when configured
- Falls back to `AUTH_TOKEN` otherwise
- Only affects trusted `POST /api/collect` ingestion using `tid`

### Auth hardening

- Constant-time comparison for token checks
- Tenant IDs validated before SQL use or KV access
- Scoped tokens enforce expiry before query execution

---

## Ingestion Pipeline

For every accepted collect request the worker performs:

1. Body read with a streaming 64 KB size cap
2. JSON parse and required field validation for `t` and `p`
3. Tenant resolution
4. Event normalization:

- `beacon` duration clamped to `0..3600`
- event names sanitized and capped at 100 chars
- page paths sanitized

5. Bot filtering using the request User-Agent
6. Visitor hash generation using tenant ID + IP + UA + current Riyadh day + `FINGERPRINT_SECRET` (tenant-scoped so the same visitor cannot be correlated across tenants; rotates daily)
7. Geo, device, referrer, and UTM extraction
8. `env.ANALYTICS.writeDataPoint()` fire-and-forget write

The worker returns `204 No Content` for successful collect requests.

---

## Query Pipeline

`src/lib/query.ts` contains the pre-built Analytics Engine SQL queries for:

- slim overview totals (views, unique visitors, avg time-on-page) in one SQL
- page rankings
- referrers and UTM sources
- geographic breakdown
- device breakdown
- visitors online now
- custom events
- batched dashboard sections

Each statement's answer is cached 60s (bounded isolate Map L1 + Workers Cache API), with the moment it was read, so dashboard polls do not re-query Analytics Engine. `/api/sections` still needs five exact grouped queries: Analytics Engine does not support `UNION`/`JOIN`, and combining the dimensions into one bounded result would silently truncate or approximate per-section counts. The shared cache, canonical parameter buckets, in-flight coalescing, and query quota bound that unavoidable fan-out. Object answers (overview, realtime, sections) report `asOf`, the age of their oldest read.

### Online now

One statement counts the visitors of the last 30 minutes for every academy of the environment (`GROUP BY index1`, up to
10,000 rows), so however many dashboards are open it is one query a minute in each isolate or colo. The answer stays in
the Worker (isolate L1 and colo cache): a request gets its own academy's number, `0` when the academy is not listed, and
never another row. An answer that reached 10,000 rows may be cut off, so an academy missing from it is counted by a
statement of its own instead.

A cold dashboard page therefore costs one overview statement, five section statements and the shared live one; a page
opened again within 60 seconds costs none.

### Refused queries

A query is never tried twice inside one request.

- **Temporary** (the binding marks the error `retryable`, or the query runs past 5 s): the statement is not asked again for 15 s, then 30, 60 and 120 s on consecutive failures, starting over after a success. The block is remembered in the isolate and in the colo cache. Five temporary failures with no success within 60 s stop every query of the isolate for 30 s. Meanwhile the last answer the statement gave stands in, with its own age and `stale: true`, for up to one hour (five minutes for the online-now count); it is never cached as a fresh answer. With none, the route answers `503` with `Retry-After`.
- **Permanent** (anything else): never answered by an older read, not asked again for 60 s, `502`.

The first failure of an episode writes one `analytics-read-failed` row (`temporary` or `permanent`) to the `TENANT_ANALYTICS` dataset for the alert check of `manhali-async` (docs/cloudflare/alerts.md in the platform repository). A temporary episode that is still failing writes the row again every four minutes, so a lasting one reaches the alert from a single isolate. A temporary episode ends with the next successful query; a permanent one after ten minutes without a permanent failure.

Visitor counts returned as `uniqueVisitors` are unique daily visitors. The underlying visitor hash intentionally rotates every Riyadh day, so these values should not be interpreted as a cross-day person count.

The query layer validates `tenantId` before embedding it into SQL as a quoted literal.

---

## Daily Rollup

Analytics Engine deletes raw rows after 90 days, so a cron (`*/10 * * * *`) keeps the history in D1. Nothing reads it
yet.

**The day** is a Riyadh day (a fixed UTC+3), defined once in `src/lib/day.ts`. The visitor hash rotates on the same day,
so a closed day holds one hash per visitor. Rows written before the hash moved from the UTC day count up to about 2%
more visitors.

**Which days.** A day can be closed from 30 minutes after its end. Due are the days not in `closed_days` that began at
most 89 days ago: a partly expired day is never stored. A run closes at most 3 and tries at most 6, so the backfill of
89 days takes about five hours and a missed day heals by itself. There is no operator command or route for it. A run
also stops taking days once those it closed have read 30,000 rows.

**Order.** Each try is written to `close_attempts` before the day is read, so a run the platform kills still leaves it.
Days with fewer tries go first, then yesterday, then the oldest (they expire first): a day that fails or gets the run
killed goes behind the other open days.

**Reads** (`src/lib/rollup-read.ts`). Six grouped statements per day over every academy (totals, pages, referrers, geo,
devices, custom events), one after the other through `ANALYTICS_SQL`, without the dashboard caches. `visitors` is counted
over pageview and beacon rows, as in the dashboard's overview.

Collect is public, so academies' lists can be made endlessly long. Paths are cut to 520 characters in the statement. An
answer of 10,000 rows may be cut, but it holds the largest rows of the whole platform. It is followed by one statement
that counts each academy's views in that list and the distinct values of each column; an academy has at most as many rows
as the product of those values, and as its views. The list is then read again, by academy:

1. Academies with at most 2,000 rows, several to a statement (up to 9,000 rows), those with the fewest rows first across
   all lists. Devices go before everything: an academy has only a few.
2. The longer ones, and those step 1 had no room for, one to a statement for their top 200 rows: all pages first, then the
   next list, and within a list those with the fewest rows first. What 100 of these can cost is kept back from step 1.
3. Whoever the day's bounds do not reach keeps the rows the first answer held of them, which are their largest too.

So one flooded academy, or dozens, cost no other its history. Only when more than a hundred academies have a list flooded
on the same day can another academy with a long list be left with step 3. Its totals stay exact and the list is marked.
Rows are handed on as they arrive: a list is trimmed to what is stored.

A list that was not read whole is named in the academy's `partial`, and its `other` counts every row not held. The
number of lists left at step 3 is logged (`analytics_rollup_lists_shortened`).

**Bounds.** A day may use 300 statements, 300,000 rows and 60 million characters of text (one answer may pass the last
two). Lists give way to them; only totals that do not fit, or a refused statement, keep a day open. A run uses at most
350 statements and starts a day only when it can give it all of its bounds.

**CPU.** Production allows 500 ms an invocation. Measured with a fake binding on a development machine, not on Workers: a
day of today's size takes a few milliseconds, and days at the bounds up to about 250 ms (2,000 academies with 100 pages
and 50 places each). Such a day passes the bounds, so some of its lists are `partial`; before the fleet grows that large,
raise `limits.cpu_ms` and the bounds together.

A refused statement leaves the day open and writes nothing of it; it is reported through `analytics-read-failed`. A
temporary refusal or a hung statement also ends the run, because the account's query limit is shared with production.

**Tables** (`migrations/`). `day_rollups` holds one row per academy and day; an academy without one had no visits on a
day listed in `closed_days`. `breakdowns` is versioned JSON of at most 32 KiB (`src/lib/day-breakdowns.ts`): the top 100
pages, 50 referrers, 50 places and 50 events, and every device type; the rest is added up in `other`. `close_attempts`
counts the tries of each day. `erased_tenants` lists deleted academies, which the write statement itself leaves out. No
visitor hash is stored.

**Erasure.** `DELETE /api/admin/rollups?tenant_id=...` (the current admin token) marks the academy in `erased_tenants`
and deletes its days in one batch, then answers `200` with `deletedRows`. Asking again deletes nothing and renews the
mark. The platform's academy deletion waits for that `200`, so a missing binding or a D1 failure answers `500`.

**Writes** are upserts in D1 batches, and `closed_days` is written after the last one, so a repeated, interrupted or
overlapping run ends in the same rows. After yesterday closes, days older than 25 months and erasure marks older than
120 days are deleted.

**Late.** A run writes at most one `analytics-rollup-late` row to `TENANT_ANALYTICS`, before it reads anything when
earlier runs already left a reason: `expiring` when a day that has been tried has less than two days of raw rows left,
otherwise `yesterday` when yesterday was tried and is still open six hours after its end, or any day has been tried six
times. A run also says `yesterday` when it failed at something other than a refused query (D1, the configuration, totals
past the day's bounds). A day no run has reached yet, as in the first backfill, says nothing.

---

## Security And Privacy

### Bot filtering

- Free-tier User-Agent regex matching for common crawlers, headless browsers, HTTP clients, SEO bots, and AI bots
- Empty or very short User-Agent strings are rejected

### CORS

- Public routes return `Access-Control-Allow-Origin: *`
- Authenticated routes echo the request origin with `Vary: Origin`
- Preflight responses include a 24-hour `Access-Control-Max-Age`

### Input validation

- `days` canonicalized to `1`, `7`, `30`, or `90`
- `limit` canonicalized to `10`, `20`, `50`, or `100`
- hostnames validated before domain writes
- country overrides limited to two uppercase letters

### Privacy guarantees

- No cookies
- No localStorage
- No client-side fingerprinting
- Visitor identity rotates daily, preventing cross-day tracking

`POST /api/collect` is rate-limited in-worker, per Cloudflare location, at 300
events/minute per `CF-Connecting-IP` and 1,200 events/minute per site plus per
origin. The first threshold allows 150 complete pageview+beacon lifecycles per
minute, sized so visitors behind shared/NAT client IPs do not throttle each
other; the second caps 600 lifecycles and runs before domain KV. Counters are
per-location and eventually consistent, so they are an approximate abuse bound
rather than exact accounting. Authenticated server-to-server ingest skips both
public limits and the UA bot filter (library user agents such as `undici` or
`curl` are legitimate there and would otherwise be dropped silently).
Authenticated query routes have separate counters per location. Every
tenant/token pair (the token subject is SHA-256-derived) gets 60 requests/minute,
the shared admin token included, and each token also has a total: 60/minute for a
scoped token, so changing tenant IDs cannot evade it, and 6000/minute for the
admin token, a runaway guard only since it serves every tenant. The pair is
charged first, so one academy's refused requests never use up the shared total.
Failed authentication
attempts consume a 60 requests/minute per-IP bucket in the query namespace. All
bindings fail closed outside local development, exceeded limits return `429` with
the appropriate CORS policy, and each Analytics Engine SQL call aborts after 5
seconds. Rejected collect requests emit a `rate_limit_tripped` log at most once
per scope per minute so an attacker cannot amplify the log budget.

---

## Tracker Behavior

The generated tracker script is intentionally small and framework-agnostic.

### Automatic events

| Event      | Trigger                           | Notes                                                       |
| ---------- | --------------------------------- | ----------------------------------------------------------- |
| `pageview` | initial load                      | Includes `document.referrer` and UTM params                 |
| `beacon`   | `visibilitychange` and `pagehide` | Sends time-on-page in seconds                               |
| `pageview` | SPA navigation                    | Hooks `pushState`, `replaceState`, and `popstate` (History API) |
| `event`    | `window.manhali.track(name)`      | Sends custom event names                                    |

### Exposed browser API

- `window.manhali.track(name)`
- `window.manhali.pageview()`

### Transport

- Primary: `navigator.sendBeacon()`
- Fallbacks: `fetch(..., { keepalive: true })`, then `XMLHttpRequest`

The beacon helper only emits a time-on-page beacon once a page has been visible
for at least ~0.5 s, and leaves its sent-flag unset when it does not — a session
that starts with a quick hide still beacons after a later, longer visit. Hash-only
navigation (`#/route`) never emits a pageview: fragment changes are not tracked so
that anchor links are not counted as page views.

### Response caching

The tracker response is cached with:

```text
Cache-Control: public, max-age=3600, stale-while-revalidate=86400
```

---

## File Map

```text
migrations/               D1 schema of the daily rollups
src/
├── index.ts              Main worker router, collect and cron handlers
├── env.ts                Typed Cloudflare env bindings
├── lib/
│   ├── auth.ts           Admin auth, scoped tokens, ingest auth
│   ├── bot-filter.ts     Free-tier bot detection
│   ├── cors.ts           Public/private CORS helpers
│   ├── day.ts            The Riyadh day
│   ├── day-breakdowns.ts Stored lists of a day: shape, size cap and parser
│   ├── fingerprint.ts    Daily visitor hash generation
│   ├── ingest.ts         Analytics Engine write path
│   ├── query.ts          Analytics Engine SQL query functions
│   ├── rollup.ts         The cron run: which days to close, and the late signal
│   ├── rollup-read.ts    A day's statements and their split at the row limit
│   ├── rollup-store.ts   D1 writes, erasure and retention
│   ├── schema.ts         Blob/double slot mapping and response types
│   ├── tenant.ts         Tenant resolution and domain cache
│   ├── ua-parser.ts      Device and referrer parsing
│   └── utils.ts          Shared validation and sanitization helpers
├── routes/
│   └── admin.ts          Domain management, scoped-token minting and history erasure
└── tracker/
   └── script.ts         Parameterized tracker script generator
```

---

## Known Limitations

### 90-day retention

Analytics Engine retains data for 90 days, so no query reaches beyond that window even if callers request longer periods. The daily rollups keep 25 months, but no route reads them yet.

### Sampling impact on unique daily visitors

The engine weights counts and sums, but `COUNT(DISTINCT blob3)` still reflects Analytics Engine's sampled dataset under very high traffic volumes. `blob3` rotates daily by design, so multi-day queries report unique daily visitors rather than cross-day identity.

### Literals instead of bound parameters

The SQL binding accepts `params`, but the caches key on the statement text, so every value is written into it. Tenant
IDs are validated and quoted before query execution; quote doubling is the only escape relied on.

---

## Quick Commands

```bash
# Local dev
bun run dev

# Test
bun run test

# Deploy
bun run deploy:production
bun run deploy:sandbox

# Apply the rollup migrations (before the deploy that needs them)
bun run db:migrate:production
bun run db:migrate:sandbox

# Tail logs
bun run tail

# Secrets
wrangler secret put AUTH_TOKEN
wrangler secret put FINGERPRINT_SECRET
wrangler secret put INGEST_TOKEN

# KV namespace
wrangler kv namespace create DOMAINS_KV
```
