import { describe, expect, it } from "vitest";
import { LoginRateLimiter } from "../../../src/server/api/login-rate-limit.ts";
import { LOGIN_BACKOFF_BASE_MS, LOGIN_BACKOFF_MAX_MS, LOGIN_BUCKETS_MAX, LOGIN_RATE_PER_MIN } from "../../../src/shared/defaults.ts";

const MINUTE = 60_000;

function limiter(capacity?: number) {
  const clock = { now: 1_800_000_000_000 };
  return { clock, limiter: new LoginRateLimiter({ now: () => clock.now, ...(capacity === undefined ? {} : { capacity }) }) };
}

const keys = (username: string, ip = "192.0.2.1") => ({ username, ip });

describe("LoginRateLimiter", () => {
  it("starts a block once failures reach the limit and neither extends nor escalates it while it runs", () => {
    const { clock, limiter: l } = limiter();
    for (let i = 0; i < LOGIN_RATE_PER_MIN; i += 1) {
      expect(l.check(keys("alice"))).toBeUndefined();
      l.recordFailure(keys("alice"));
    }
    expect(l.check(keys("alice"))).toEqual({ retryAfterMs: LOGIN_BACKOFF_BASE_MS, blockStarted: true });
    for (let i = 0; i < 50; i += 1) {
      expect(l.check(keys("alice"))).toEqual({ retryAfterMs: LOGIN_BACKOFF_BASE_MS, blockStarted: false });
    }
    clock.now += LOGIN_BACKOFF_BASE_MS - 1;
    expect(l.check(keys("alice"))).toEqual({ retryAfterMs: 1, blockStarted: false });
    clock.now += 1;
    // Over: the failures still in the window start the next block, twice as long.
    expect(l.check(keys("alice"))).toEqual({ retryAfterMs: 2 * LOGIN_BACKOFF_BASE_MS, blockStarted: true });
  });

  it("caps a block at LOGIN_BACKOFF_MAX_MS", () => {
    const { clock, limiter: l } = limiter();
    for (let i = 0; i < LOGIN_RATE_PER_MIN; i += 1) l.recordFailure(keys("alice"));
    let block = 0;
    for (let k = 0; k < 12; k += 1) {
      const refusal = l.check(keys("alice"));
      expect(refusal?.blockStarted).toBe(true);
      block = refusal?.retryAfterMs ?? 0;
      clock.now += block;
      // Failures that keep arriving (attempts admitted before a block began) keep the window full.
      for (let i = 0; i < LOGIN_RATE_PER_MIN; i += 1) l.recordFailure(keys("alice"));
    }
    expect(block).toBe(LOGIN_BACKOFF_MAX_MS);
  });

  it("forgets a bucket once its failures left the window and its block ended", () => {
    const { clock, limiter: l } = limiter();
    for (let i = 0; i < LOGIN_RATE_PER_MIN; i += 1) l.recordFailure(keys("alice"));
    expect(l.check(keys("alice"))?.blockStarted).toBe(true);
    clock.now += MINUTE + LOGIN_BACKOFF_BASE_MS;
    expect(l.check(keys("alice"))).toBeUndefined();
    // The next block starts from the first step again.
    for (let i = 0; i < LOGIN_RATE_PER_MIN; i += 1) l.recordFailure(keys("alice"));
    expect(l.check(keys("alice"))?.retryAfterMs).toBe(LOGIN_BACKOFF_BASE_MS);
  });

  it("keeps at most its capacity of buckets: stale ones make room, otherwise a new source is refused", () => {
    const { clock, limiter: l } = limiter(4);
    // Two sources fill the four buckets (a username and an address each).
    l.recordFailure(keys("a", "192.0.2.1"));
    clock.now += 10_000;
    l.recordFailure(keys("b", "192.0.2.2"));
    // A known source still gets in; a new one is refused until the oldest bucket goes stale.
    expect(l.check(keys("a", "192.0.2.1"))).toBeUndefined();
    const refused = l.check(keys("c", "192.0.2.3"));
    expect(refused).toEqual({ retryAfterMs: MINUTE - 10_000, blockStarted: false });
    // A failure admitted just before the table filled up is not recorded beyond it.
    l.recordFailure(keys("c", "192.0.2.3"));
    expect(l.check(keys("c", "192.0.2.3"))).toEqual(refused);
    clock.now += MINUTE - 10_000;
    expect(l.check(keys("c", "192.0.2.3"))).toBeUndefined();
    l.recordFailure(keys("c", "192.0.2.3"));
    // The buckets of a still-counting source were never evicted to make room.
    for (let i = 1; i < LOGIN_RATE_PER_MIN; i += 1) l.recordFailure(keys("b", "192.0.2.2"));
    expect(l.check(keys("b", "192.0.2.2"))?.blockStarted).toBe(true);
  });

  it("defaults to LOGIN_BUCKETS_MAX buckets", () => {
    const { limiter: l } = limiter();
    for (let i = 0; i < LOGIN_BUCKETS_MAX / 2; i += 1) l.recordFailure(keys(`user-${i}`, `10.0.${Math.floor(i / 256)}.${i % 256}`));
    expect(l.check(keys("user-0", "10.0.0.0"))).toBeUndefined();
    expect(l.check(keys("newcomer", "203.0.113.1"))?.blockStarted).toBe(false);
  });
});
