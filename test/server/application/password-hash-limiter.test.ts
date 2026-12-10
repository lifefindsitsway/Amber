import { describe, expect, it } from "vitest";
import { PasswordHashLimiter } from "../../../src/server/application/password-hash-limiter.ts";
import { isAmberError } from "../../../src/server/domain/errors.ts";
import type { PasswordHasher } from "../../../src/server/ports/password-hasher.ts";
import { PASSWORD_HASH_CONCURRENCY, PASSWORD_HASH_QUEUE_MAX } from "../../../src/shared/defaults.ts";

/** A hasher whose every operation waits until the test settles it, in start order. */
function heldHasher() {
  const pending: Array<{ label: string; settle: (outcome: "ok" | "fail") => void }> = [];
  const started: string[] = [];
  const operation = <T,>(label: string, value: T): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      started.push(label);
      pending.push({ label, settle: (outcome) => (outcome === "ok" ? resolve(value) : reject(new Error(`${label} failed`))) });
    });
  const hasher: PasswordHasher = {
    hash: (password) => operation(`hash:${password}`, `<hash of ${password}>`),
    verify: (_hash, password) => operation(`verify:${password}`, { valid: true, needsRehash: false }),
  };
  const settleNext = async (outcome: "ok" | "fail" = "ok"): Promise<void> => {
    pending.shift()?.settle(outcome);
    // Let the limiter hand the slot over before the test looks again.
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { hasher, started, settleNext };
}

const classOf = async (work: Promise<unknown>): Promise<string | undefined> => {
  try {
    await work;
    return undefined;
  } catch (error) {
    return isAmberError(error) ? error.appError.class : String(error);
  }
};

describe("PasswordHashLimiter", () => {
  it("runs PASSWORD_HASH_CONCURRENCY at once, queues PASSWORD_HASH_QUEUE_MAX in order and refuses the rest at once", async () => {
    const { hasher, started, settleNext } = heldHasher();
    const limiter = new PasswordHashLimiter(hasher);
    const admitted = Array.from({ length: PASSWORD_HASH_CONCURRENCY + PASSWORD_HASH_QUEUE_MAX }, (_, i) =>
      i % 2 === 0 ? limiter.hash(`p${i}`) : limiter.verify("<hash>", `p${i}`),
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(limiter.load()).toEqual({ running: PASSWORD_HASH_CONCURRENCY, waiting: PASSWORD_HASH_QUEUE_MAX });
    expect(started).toHaveLength(PASSWORD_HASH_CONCURRENCY);
    expect(await classOf(limiter.verify("<hash>", "one too many"))).toBe("rate_limited");
    expect(await classOf(limiter.hash("one too many"))).toBe("rate_limited");

    for (let i = 0; i < admitted.length; i += 1) await settleNext();
    await Promise.all(admitted);
    expect(started).toEqual(admitted.map((_, i) => (i % 2 === 0 ? `hash:p${i}` : `verify:p${i}`)));
    expect(limiter.load()).toEqual({ running: 0, waiting: 0 });
  });

  it("gives the slot back when an operation fails", async () => {
    const { hasher, settleNext } = heldHasher();
    const limiter = new PasswordHashLimiter(hasher, { concurrency: 1, queueMax: 1 });
    const first = classOf(limiter.hash("a"));
    const second = classOf(limiter.hash("b"));
    await new Promise((resolve) => setImmediate(resolve));
    expect(await classOf(limiter.hash("c"))).toBe("rate_limited");
    await settleNext("fail");
    expect(await first).toBe("Error: hash:a failed");
    expect(limiter.load()).toEqual({ running: 1, waiting: 0 });
    await settleNext("fail");
    expect(await second).toBe("Error: hash:b failed");
    expect(limiter.load()).toEqual({ running: 0, waiting: 0 });
    const third = limiter.hash("d");
    await settleNext();
    expect(await third).toBe("<hash of d>");
  });
});
