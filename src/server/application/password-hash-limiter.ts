import { PASSWORD_HASH_CONCURRENCY, PASSWORD_HASH_QUEUE_MAX } from "../../shared/defaults.ts";
import { amberError } from "../domain/errors.ts";
import type { PasswordHasher } from "../ports/password-hasher.ts";

/**
 * Bounds the memory-hard work any burst of requests can cause: at most
 * `PASSWORD_HASH_CONCURRENCY` hashes or verifications run at once and at most
 * `PASSWORD_HASH_QUEUE_MAX` wait for a turn, in arrival order. Anything beyond is refused at
 * once with `rate_limited` instead of piling up. A slot is handed back however the work ends,
 * failures included.
 *
 * Every password operation of the server goes through one instance of this (login, the
 * dummy verification of unknown names, setup, the preset administrator, password changes,
 * `reset-password`). With the login throttle in front, this also caps how many wrong
 * passwords a burst can try before its first failure is counted.
 */
export class PasswordHashLimiter implements PasswordHasher {
  private readonly inner: PasswordHasher;
  private readonly concurrency: number;
  private readonly queueMax: number;
  private running = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(inner: PasswordHasher, options: { concurrency?: number; queueMax?: number } = {}) {
    this.inner = inner;
    this.concurrency = options.concurrency ?? PASSWORD_HASH_CONCURRENCY;
    this.queueMax = options.queueMax ?? PASSWORD_HASH_QUEUE_MAX;
  }

  hash(password: string): Promise<string> {
    return this.run(() => this.inner.hash(password));
  }

  verify(passwordHash: string, password: string): Promise<{ valid: boolean; needsRehash: boolean }> {
    return this.run(() => this.inner.verify(passwordHash, password));
  }

  /** Operations running and waiting, for tests and diagnostics. */
  load(): { running: number; waiting: number } {
    return { running: this.running, waiting: this.waiting.length };
  }

  private async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.running < this.concurrency) {
      this.running += 1;
    } else if (this.waiting.length < this.queueMax) {
      // The finishing operation hands its slot over directly, so `running` stays counted.
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    } else {
      throw amberError("rate_limited", "password hashing is saturated");
    }
    try {
      return await work();
    } finally {
      const next = this.waiting.shift();
      if (next === undefined) {
        this.running -= 1;
      } else {
        next();
      }
    }
  }
}
