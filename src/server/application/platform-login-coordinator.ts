import type { Platform } from "../domain/platform.ts";
import type { Repository, RepositoryScope } from "../ports/repository.ts";

/** The session that started a background login attempt; re-checked before its result is written. */
export interface LoginSessionGuard {
  /** False once the session is revoked, expired or its user suspended. */
  valid(): boolean;
}

/** Where a `(userId, platform)` pair stood when it was observed; a later write is refused once it moved on. */
export interface LoginMark {
  readonly owner: string;
  readonly platform: Platform;
  readonly generation: number;
}

/** A background login attempt registered with the coordinator; its result is written through `commit`. */
export interface LoginTicket extends LoginMark {
  readonly kind: "ticket";
}

/** The result of `commit`: `stale` means nothing was written. */
export type LoginCommit<T> = { ok: true; value: T } | { ok: false };

export interface BeginLoginOptions {
  /** The session that started the attempt; `null` without sessions (local mode). */
  session: LoginSessionGuard | null;
  /**
   * Ends the attempt because something else took its place: called at most once, never
   * from inside a database transaction. A returned promise is awaited by `close()`.
   */
  cancel: () => void | Promise<void>;
}

interface Registration {
  readonly ticket: LoginTicket;
  readonly session: LoginSessionGuard | null;
  readonly cancel: () => void | Promise<void>;
  cancelled: boolean;
}

interface PairState {
  generation: number;
  readonly attempts: Set<Registration>;
}

export interface PlatformLoginCoordinatorOptions {
  repository: Repository;
}

/**
 * Serializes every write of a platform login. Each `(userId, platform)` pair has an
 * in-process generation number. A background attempt (QR code, login window) registers with
 * `begin` and gets a ticket; registering cancels the pair's other unfinished attempts and
 * moves the generation on. Its result is written through `commit`, which in one transaction
 * checks that the ticket's generation is still the pair's, that the user still exists and is
 * active, and that the session that started the attempt is still valid; a successful write
 * moves the generation on again. A write without a ticket (pasted cookies, reading a browser)
 * goes through `directWrite`, and removing the login, suspending or deleting the user and
 * resetting every credential go through the `cancel*` methods: each moves the generation on
 * and cancels the unfinished attempts, so a result that arrives later is never written over
 * what replaced it. `observe` / `writeIfCurrent` let a credential check write its verdict only
 * if the login it checked is still the stored one.
 *
 * Everything here is synchronous and single-process: the database transaction and the
 * generation check cannot interleave with another write.
 */
export class PlatformLoginCoordinator {
  private readonly repository: Repository;
  private readonly pairs = new Map<string, PairState>();
  /** Promises of cancellations still running, awaited by `close()`. */
  private readonly pending = new Set<Promise<void>>();
  private closed = false;

  constructor(options: PlatformLoginCoordinatorOptions) {
    this.repository = options.repository;
  }

  /**
   * Registers a background attempt: the pair's other unfinished attempts are cancelled and
   * their tickets stop being current. After `close()` the new attempt is cancelled at once.
   */
  begin(owner: string, platform: Platform, options: BeginLoginOptions): LoginTicket {
    const pair = this.pair(owner, platform);
    this.cancelAttempts(pair);
    pair.generation += 1;
    const ticket: LoginTicket = { kind: "ticket", owner, platform, generation: pair.generation };
    const registration: Registration = { ticket, session: options.session, cancel: options.cancel, cancelled: false };
    pair.attempts.add(registration);
    if (this.closed) {
      this.cancelAttempts(pair);
    }
    return ticket;
  }

  /** The attempt is over (whatever its outcome): it is no longer cancelled by later writes. */
  finish(ticket: LoginTicket): void {
    const pair = this.pairs.get(pairKey(ticket.owner, ticket.platform));
    for (const registration of pair?.attempts ?? []) {
      if (registration.ticket === ticket) {
        pair?.attempts.delete(registration);
      }
    }
  }

  /** Whether a write with this ticket could still succeed as far as the generation goes. */
  isCurrent(ticket: LoginTicket): boolean {
    return !this.closed && this.pairs.get(pairKey(ticket.owner, ticket.platform))?.generation === ticket.generation;
  }

  /**
   * Writes an attempt's result: in one transaction, only if the ticket is still current, the
   * user exists and is active and the attempt's session is still valid. On success the
   * generation moves on, so nothing else holding the old generation can write after it.
   */
  commit<T>(ticket: LoginTicket, write: (scope: RepositoryScope) => T): LoginCommit<T> {
    const registration = [...(this.pairs.get(pairKey(ticket.owner, ticket.platform))?.attempts ?? [])].find((entry) => entry.ticket === ticket);
    return this.repository.withTransaction((scope): LoginCommit<T> => {
      const pair = this.pair(ticket.owner, ticket.platform);
      if (this.closed || pair.generation !== ticket.generation || registration === undefined || registration.cancelled) {
        return { ok: false };
      }
      const user = scope.users.get(ticket.owner);
      if (user === undefined || user.status !== "active") {
        return { ok: false };
      }
      if (registration.session !== null && !registration.session.valid()) {
        return { ok: false };
      }
      const value = write(scope);
      pair.generation += 1;
      return { ok: true, value };
    });
  }

  /**
   * A write without a ticket, such as pasted cookies: it always wins. Once it committed, the
   * pair's generation moves on and its unfinished attempts are cancelled; a write that throws
   * changes nothing. `write` runs inside the transaction and must be synchronous.
   */
  directWrite<T>(owner: string, platform: Platform, write: (scope: RepositoryScope) => T): T {
    const pair = this.pair(owner, platform);
    const { value } = this.repository.withTransaction((scope) => {
      const result = write(scope);
      pair.generation += 1;
      return { value: result };
    });
    this.cancelAttempts(pair);
    return value;
  }

  /** Where the pair stands now; for `writeIfCurrent` after slow work such as a credential check. */
  observe(owner: string, platform: Platform): LoginMark {
    return { owner, platform, generation: this.pair(owner, platform).generation };
  }

  /**
   * Writes only if nothing replaced or removed the pair's login since `mark` was taken. Does
   * not move the generation: it records something about the login, it does not replace it.
   */
  writeIfCurrent(mark: LoginMark, write: (scope: RepositoryScope) => void): boolean {
    return this.repository.withTransaction((scope) => {
      if (this.closed || this.pair(mark.owner, mark.platform).generation !== mark.generation) {
        return false;
      }
      write(scope);
      return true;
    });
  }

  /** The login of one pair was removed: its attempts end and no earlier result may be written. */
  cancelPlatform(owner: string, platform: Platform): void {
    const pair = this.pair(owner, platform);
    pair.generation += 1;
    this.cancelAttempts(pair);
  }

  /** The user was suspended or is being deleted: every pair of theirs moves on. */
  cancelOwner(owner: string): void {
    const prefix = `${owner}\u0000`;
    for (const [key, pair] of this.pairs) {
      if (key.startsWith(prefix)) {
        pair.generation += 1;
        this.cancelAttempts(pair);
      }
    }
  }

  /** Every credential was reset: every pair moves on. */
  cancelAll(): void {
    for (const pair of this.pairs.values()) {
      pair.generation += 1;
      this.cancelAttempts(pair);
    }
  }

  /**
   * Shutdown: every attempt is cancelled and no write goes through any more. Resolves once
   * the cancellations, and those still running from before, have finished; never rejects.
   */
  async close(): Promise<void> {
    this.closed = true;
    this.cancelAll();
    while (this.pending.size > 0) {
      await Promise.all([...this.pending]);
    }
  }

  private pair(owner: string, platform: Platform): PairState {
    const key = pairKey(owner, platform);
    let pair = this.pairs.get(key);
    if (pair === undefined) {
      pair = { generation: 0, attempts: new Set() };
      this.pairs.set(key, pair);
    }
    return pair;
  }

  private cancelAttempts(pair: PairState): void {
    for (const registration of [...pair.attempts]) {
      pair.attempts.delete(registration);
      if (registration.cancelled) {
        continue;
      }
      registration.cancelled = true;
      let result: void | Promise<void>;
      try {
        result = registration.cancel();
      } catch {
        // A cancellation that throws has nothing left to wait for; the attempt cannot write anyway.
        continue;
      }
      if (result instanceof Promise) {
        const settled: Promise<void> = result.then(
          () => undefined,
          () => undefined,
        );
        const tracked = settled.finally(() => this.pending.delete(tracked));
        this.pending.add(tracked);
      }
    }
  }
}

function pairKey(owner: string, platform: Platform): string {
  return `${owner}\u0000${platform}`;
}
