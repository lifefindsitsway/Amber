import { LOGIN_BACKOFF_BASE_MS, LOGIN_BACKOFF_MAX_MS, LOGIN_BUCKETS_MAX, LOGIN_RATE_PER_MIN } from "../../shared/defaults.ts";

const WINDOW_MS = 60_000;

interface Bucket {
  failures: number[];
  /** Blocks started so far; the k of the backoff formula. */
  strikes: number;
  blockedUntil: number;
}

/** Why an attempt is refused before its password is checked. */
export interface LoginRefusal {
  retryAfterMs: number;
  /** This check started a block (logged once); later refusals during it only report what is left. */
  blockStarted: boolean;
}

export interface LoginKeys {
  username: string;
  ip: string;
}

/**
 * Login throttling: a username bucket and a source-IP bucket each count failed password
 * checks in a 60 s sliding window. Once a bucket holds `LOGIN_RATE_PER_MIN` failures, the
 * next attempt starts a block, the k-th block of that bucket lasting
 * `min(LOGIN_BACKOFF_BASE_MS × 2^(k−1), LOGIN_BACKOFF_MAX_MS)`. Attempts during a block are
 * refused with the time left; they neither extend nor escalate it, so a client that keeps
 * hammering is not locked out for longer than one that waits. A success clears the username
 * bucket.
 *
 * At most `LOGIN_BUCKETS_MAX` buckets exist. When they are all taken, stale ones are swept;
 * if none is stale, an attempt that would need a new bucket is refused rather than evicting
 * a bucket that still counts or blocks. In-process state, valid because Amber runs as a
 * single process; nothing locks an account globally.
 */
export class LoginRateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly now: () => number;
  private readonly capacity: number;

  constructor(options: { now?: () => number; capacity?: number } = {}) {
    this.now = options.now ?? Date.now;
    this.capacity = options.capacity ?? LOGIN_BUCKETS_MAX;
  }

  /** `undefined` when the attempt may proceed. */
  check(keys: LoginKeys): LoginRefusal | undefined {
    const now = this.now();
    let refusal: LoginRefusal | undefined;
    const refuse = (retryAfterMs: number, blockStarted: boolean): void => {
      refusal = { retryAfterMs: Math.max(refusal?.retryAfterMs ?? 0, retryAfterMs), blockStarted: (refusal?.blockStarted ?? false) || blockStarted };
    };
    const missing = bucketKeys(keys).filter((key) => !this.buckets.has(key));
    for (const key of bucketKeys(keys)) {
      const bucket = this.buckets.get(key);
      if (bucket === undefined) {
        continue;
      }
      bucket.failures = bucket.failures.filter((at) => now - at < WINDOW_MS);
      if (bucket.blockedUntil > now) {
        refuse(bucket.blockedUntil - now, false);
      } else if (bucket.failures.length >= LOGIN_RATE_PER_MIN) {
        bucket.strikes += 1;
        const backoff = Math.min(LOGIN_BACKOFF_BASE_MS * 2 ** (bucket.strikes - 1), LOGIN_BACKOFF_MAX_MS);
        bucket.blockedUntil = now + backoff;
        refuse(backoff, true);
      } else if (bucket.failures.length === 0) {
        this.buckets.delete(key);
        missing.push(key);
      }
    }
    if (refusal === undefined && missing.length > 0 && !this.hasRoomFor(missing.length, now)) {
      refuse(this.untilRoom(now), false);
    }
    return refusal;
  }

  recordFailure(keys: LoginKeys): void {
    const now = this.now();
    for (const key of bucketKeys(keys)) {
      let bucket = this.buckets.get(key);
      if (bucket === undefined) {
        // Never beyond the cap, even for an attempt admitted just before it filled up.
        if (!this.hasRoomFor(1, now)) {
          continue;
        }
        bucket = { failures: [], strikes: 0, blockedUntil: 0 };
        this.buckets.set(key, bucket);
      }
      bucket.failures.push(now);
    }
  }

  recordSuccess(keys: Pick<LoginKeys, "username">): void {
    this.buckets.delete(`u:${keys.username}`);
  }

  /** Whether `count` new buckets fit, sweeping stale ones first when they would not. */
  private hasRoomFor(count: number, now: number): boolean {
    if (this.buckets.size + count <= this.capacity) {
      return true;
    }
    for (const [key, bucket] of this.buckets) {
      if (staleAt(bucket) <= now) {
        this.buckets.delete(key);
      }
    }
    return this.buckets.size + count <= this.capacity;
  }

  /** How long until the first bucket goes stale and frees its place. */
  private untilRoom(now: number): number {
    let earliest = Number.POSITIVE_INFINITY;
    for (const bucket of this.buckets.values()) {
      earliest = Math.min(earliest, staleAt(bucket));
    }
    return Math.max(earliest - now, 1);
  }
}

function bucketKeys(keys: LoginKeys): string[] {
  return [`u:${keys.username}`, `ip:${keys.ip}`];
}

/** When a bucket no longer counts or blocks anything. */
function staleAt(bucket: Bucket): number {
  return Math.max(bucket.blockedUntil, ...bucket.failures.map((at) => at + WINDOW_MS));
}
