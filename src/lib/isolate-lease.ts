/**
 * Coalesces concurrent reads of one key across the requests an isolate serves,
 * without any request awaiting another request's promise.
 *
 * A promise's continuations run in the request that registered them, or are
 * dropped once that request has ended (Workers
 * `handle_cross_request_promise_resolution`, the default since 2024-10-14), and
 * the request's own I/O is canceled with it. So a shared in-flight promise
 * whose owner was canceled either fails every later reader with an error that
 * is not the data's, or never settles and strands them. Here only settled
 * outcomes and lease tokens cross requests:
 * - the first caller takes a lease, loads in its own request and publishes its
 *   outcome under its token: the value, or only the fact that it failed (the
 *   failure may be its own request's, so it is never handed on);
 * - a caller that finds a live lease polls, in its own request, for the
 *   outcome of every leader it has followed, and takes the first; told that a
 *   leader failed, it elects again with the other followers (one loads, the
 *   rest follow it), so an upstream outage costs one retry, not one per caller;
 * - a leader silent for `followerWaitMs` since it took the lease (most likely
 *   its request ended) is taken over: the follower that sees it loads itself,
 *   and later callers follow it. A live leader inside its wait is never
 *   superseded, however many callers arrive.
 *
 * Same design as the API Worker's `apps/backend/src/lib/isolate-lease.ts`; this
 * Worker is its own package and does not import the API's source.
 */

type Outcome<V> =
  | { readonly kind: "value"; readonly value: V }
  | { readonly kind: "leader-failed" };
/** An outcome with its publication order, so a re-election's answer is told from an older one. */
interface Published<V> {
  readonly seq: number;
  readonly outcome: Outcome<V>;
}

interface Lease {
  readonly token: string;
  /** When the leader took the lease (`performance.now`). */
  readonly takenAt: number;
}

interface Timed<T> {
  readonly item: T;
  readonly expiresAt: number;
}

const FIRST_POLL_MS = 5;
const MAX_POLL_MS = 25;
// A follower takes an outcome within one poll of its publication.
const OUTCOME_TTL_MS = 2_000;

export interface IsolateLeaseOptions {
  /** How long a lease protects its key; past it an unreleased lease is ignored. */
  readonly leaseTtlMs: number;
  /** How long a leader may stay silent, from when it took the lease, before a waiting caller loads itself. */
  readonly followerWaitMs: number;
  /** Bound on coordination state; at saturation a caller simply loads alone. */
  readonly maxKeys: number;
}

export class IsolateLeaseCoalescer<V> {
  readonly #leases = new Map<string, Timed<Lease>>();
  readonly #outcomes = new Map<string, Timed<Published<V>>>();
  /** Each key's last published outcome, for a re-electing follower whose new leader came and went between two polls. */
  readonly #latest = new Map<string, Timed<Published<V>>>();
  #published = 0;
  readonly #options: IsolateLeaseOptions;

  constructor(options: IsolateLeaseOptions) {
    this.#options = options;
  }

  async run(key: string, load: () => Promise<V>): Promise<V> {
    const watched = new Set<string>();
    let pollMs = FIRST_POLL_MS;
    // The publication order of the last failed leader followed: a later outcome is a re-election's.
    let failedAt: number | undefined;
    poll: while (true) {
      for (const token of watched) {
        const published = live(this.#outcomes, token);
        if (published === undefined) continue;
        if (published.outcome.kind === "value") return published.outcome.value;
        watched.clear();
        failedAt = Math.max(failedAt ?? published.seq, published.seq);
        pollMs = FIRST_POLL_MS;
        continue poll;
      }
      const lease = live(this.#leases, key);
      if (lease === undefined) {
        const latest = failedAt === undefined ? undefined : live(this.#latest, key);
        if (latest !== undefined && latest.seq > failedAt! && latest.outcome.kind === "value") {
          return latest.outcome.value;
        }
        break;
      }
      watched.add(lease.token);
      const silentMs =
        this.#options.followerWaitMs - (performance.now() - lease.takenAt);
      if (silentMs <= 0) break;
      await new Promise<void>((resolve) =>
        setTimeout(resolve, Math.min(pollMs, silentMs)),
      );
      pollMs = Math.min(pollMs * 2, MAX_POLL_MS);
    }

    if (!this.#leases.has(key) && this.#leases.size >= this.#options.maxKeys) {
      sweep(this.#leases);
      if (this.#leases.size >= this.#options.maxKeys) return load();
    }
    const token = crypto.randomUUID();
    this.#leases.set(key, {
      item: { token, takenAt: performance.now() },
      expiresAt: Date.now() + this.#options.leaseTtlMs,
    });
    try {
      const value = await load();
      this.#publish(key, token, { kind: "value", value });
      return value;
    } catch (error) {
      this.#publish(key, token, { kind: "leader-failed" });
      throw error;
    } finally {
      if (this.#leases.get(key)?.item.token === token) this.#leases.delete(key);
    }
  }

  clear(): void {
    this.#leases.clear();
    this.#outcomes.clear();
    this.#latest.clear();
  }

  #publish(key: string, token: string, outcome: Outcome<V>): void {
    const entry = {
      item: { seq: ++this.#published, outcome },
      expiresAt: Date.now() + OUTCOME_TTL_MS,
    };
    setBounded(this.#outcomes, token, entry, this.#options.maxKeys);
    this.#latest.delete(key);
    setBounded(this.#latest, key, entry, this.#options.maxKeys);
  }
}

/** Sets `key`; when full after a sweep, drops the oldest entry (followers take an outcome within one poll, so the
 * oldest is the one least likely to still be awaited). */
function setBounded<T>(map: Map<string, Timed<T>>, key: string, entry: Timed<T>, maxKeys: number): void {
  if (map.size >= maxKeys) sweep(map);
  if (map.size >= maxKeys) {
    const oldest = map.keys().next();
    if (!oldest.done) map.delete(oldest.value);
  }
  map.set(key, entry);
}

function live<T>(map: Map<string, Timed<T>>, key: string): T | undefined {
  const entry = map.get(key);
  if (entry === undefined) return undefined;
  if (entry.expiresAt > Date.now()) return entry.item;
  map.delete(key);
  return undefined;
}

function sweep<T>(map: Map<string, Timed<T>>): void {
  const now = Date.now();
  for (const [key, entry] of map) if (entry.expiresAt <= now) map.delete(key);
}
