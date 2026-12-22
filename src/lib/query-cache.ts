// ─── Colo Cache (Workers Cache API) ──────────────────────────────────────────
// Every failure degrades to a miss or a lost write: a broken cache makes a read
// slower and billed, never a 500.

// Cache API namespaces live on the zone, so the worker name is part of the
// namespace to keep these entries from ever overlapping another worker's.
// v2: an answer is stored with the moment it was read.
const CACHE_NAMESPACE = "analytics-query-v2:manhali-analytics";
const CACHE_ORIGIN = "https://analytics-query.manhali.internal/v1/";

// The opened cache, never the promise of opening it: a promise's continuations
// run in the request that created it and are dropped once that request ends,
// so a later request awaiting it could hang, and a failed open would be
// remembered for the isolate's lifetime. Requests arriving before the first
// open finishes each open it (cheap); the first handle is kept.
let cacheHandle: Cache | undefined;

function queryCacheHandle(): Promise<Cache> | undefined {
  try {
    if (typeof caches === "undefined" || typeof caches.open !== "function") {
      return undefined;
    }
    if (cacheHandle !== undefined) return Promise.resolve(cacheHandle);
    return caches.open(CACHE_NAMESPACE).then((cache) => (cacheHandle ??= cache));
  } catch {
    return undefined;
  }
}

/** Drops the isolate's handle, so the next access opens the cache again. */
export function forgetCacheHandle(): void {
  cacheHandle = undefined;
}

export async function hashCacheKey(material: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(material),
  );
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

export async function cacheGet<T>(key: string): Promise<T | undefined> {
  try {
    const handle = queryCacheHandle();
    if (!handle) return undefined;
    const cache = await handle;
    const hit = await cache.match(new Request(CACHE_ORIGIN + key));
    if (hit === undefined) return undefined;
    return (await hit.json()) as T;
  } catch {
    return undefined;
  }
}

export async function cachePut(
  key: string,
  value: unknown,
  maxAgeSeconds: number,
): Promise<void> {
  try {
    const handle = queryCacheHandle();
    if (!handle) return;
    const cache = await handle;
    await cache.put(
      new Request(CACHE_ORIGIN + key),
      new Response(JSON.stringify(value), {
        headers: {
          "content-type": "application/json",
          "cache-control": `max-age=${maxAgeSeconds}`,
        },
      }),
    );
  } catch {
    // A cache that cannot store is a cache miss next time.
  }
}

export async function cacheDelete(key: string): Promise<void> {
  try {
    const handle = queryCacheHandle();
    if (!handle) return;
    await (await handle).delete(new Request(CACHE_ORIGIN + key));
  } catch {
    // The entry expires on its own.
  }
}
