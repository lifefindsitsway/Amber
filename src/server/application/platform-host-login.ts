import { monotonicFactory } from "ulid";
import { HOST_BROWSER_LOGIN_CHECK_INTERVAL_MS, HOST_BROWSER_LOGIN_POLL_MS, HOST_BROWSER_LOGIN_TTL_MS } from "../../shared/defaults.ts";
import type { PlatformHostLoginAttemptDto, PlatformHostLoginStatusDto } from "../../shared/dto/platform-account.ts";
import { HOST_BROWSER_UNAVAILABLE_REASONS, type HostBrowserUnavailableReason, type HostLoginStatus } from "../../shared/enums.ts";
import { amberError, isAmberError } from "../domain/errors.ts";
import { canonicalPlatformCookies } from "../domain/platform-cookie.ts";
import type { Platform } from "../domain/platform.ts";
import type { RequestPrincipal } from "../domain/user.ts";
import type { HostBrowser, HostBrowserSession, HostCookieMeta } from "../ports/host-browser.ts";
import type { Logger } from "../ports/logger.ts";
import type { PlatformHostLogin } from "../ports/platform-login.ts";
import type { PlatformAccountService } from "./platform-accounts.ts";
import type { LoginSessionGuard, LoginTicket } from "./platform-login-coordinator.ts";
import type { PlatformRegistry } from "./platforms.ts";

export interface PlatformHostLoginServiceOptions {
  browser: HostBrowser;
  /** The platforms with an official login page, each with its hint of a finished login. */
  logins: readonly PlatformHostLogin[];
  /** Stores a confirmed login and lends the login coordinator every login write goes through. */
  accounts: Pick<PlatformAccountService, "saveAttemptLogin" | "coordinator">;
  /** `checkCredential` and `cookieDomains` of each platform. */
  platforms: Pick<PlatformRegistry, "adapterFor">;
  /** Gets attempt ids, platforms and states only: never a cookie, a URL or a path. */
  logger: Logger;
  now?: () => number;
  /** Attempt ids name the browser profile directories, so they must be ULIDs. */
  newId?: () => string;
}

type TerminalStatus = Exclude<HostLoginStatus, "waiting" | "checking">;

/** What asking the platform about the profile's cookies came to. */
type Confirmation = "saved" | "stale" | "rejected" | "retry";

interface Attempt {
  readonly id: string;
  readonly owner: string;
  readonly platform: Platform;
  readonly login: PlatformHostLogin;
  readonly expiresAt: number;
  /** The session that started the attempt; the attempt ends once it is no longer valid. */
  readonly guard: LoginSessionGuard | null;
  status: HostLoginStatus;
  reason: HostBrowserUnavailableReason | undefined;
  ticket: LoginTicket | undefined;
  /** Settles with the browser once it is open, `undefined` if it never was. */
  opened: Promise<HostBrowserSession | undefined>;
  session: HostBrowserSession | undefined;
  /** The first snapshot after the window opened: what a visitor already has. */
  baseline: readonly HostCookieMeta[] | undefined;
  /** The snapshot the platform last turned down; asked again only once the cookies change. */
  rejected: string | undefined;
  /** When the platform was last asked. */
  checkedAt: number | undefined;
  timer: NodeJS.Timeout | undefined;
  ticking: boolean;
  /** The browser exited during a step: the next step runs at once. */
  wakeAgain: boolean;
  /** Aborts an export or a check in flight once the attempt is over. */
  readonly abort: AbortController;
  /** Settles once the browser is gone and its profile removed; set by the terminal state. */
  closed: Promise<void> | undefined;
}

interface Slot {
  current: Attempt;
  /** The attempt the current one replaced: it still answers `cancelled`, nothing more is kept. */
  replacedId?: string;
}

function isOver(attempt: Attempt): boolean {
  return attempt.status !== "waiting" && attempt.status !== "checking";
}

/** Names, hosts and ciphertext digests in a stable order: equal exactly when the cookies are. */
function digestOf(snapshot: readonly HostCookieMeta[]): string {
  return snapshot
    .map((cookie) => `${cookie.host}\u0000${cookie.name}\u0000${cookie.cipherDigest}\u0000${cookie.expiresAt ?? ""}`)
    .sort()
    .join("\u0001");
}

function unavailable(reason: HostBrowserUnavailableReason): Error {
  return amberError("conflict", "the host browser cannot be used", { code: "conflict.host_browser_unavailable", details: { reason } });
}

function reasonOf(error: unknown): HostBrowserUnavailableReason | undefined {
  const reason = isAmberError(error) && error.appError.code === "conflict.host_browser_unavailable" ? error.appError.details?.["reason"] : undefined;
  return (HOST_BROWSER_UNAVAILABLE_REASONS as readonly unknown[]).includes(reason) ? (reason as HostBrowserUnavailableReason) : undefined;
}

function codeOf(error: unknown): string {
  return isAmberError(error) ? error.appError.code : "unexpected";
}

/**
 * Logging in on a platform's official page in the browser of the machine running Amber
 * (server mode, same-machine requests only). The instance has at most one such window: a
 * user starting again on the same platform replaces their own attempt, anyone else gets
 * `conflict.host_browser_busy`. Attempts live in this process only; each `(userId, platform)`
 * keeps its latest attempt, whatever its state, until a new one replaces it, and the replaced
 * one answers `cancelled`.
 *
 * Every `HOST_BROWSER_LOGIN_POLL_MS` the profile's cookie store is read (names and ciphertext
 * digests only). When the platform's hint says the user may be logged in, at most every
 * `HOST_BROWSER_LOGIN_CHECK_INTERVAL_MS`, the cookies are exported, filtered to the
 * platform's domains and handed to `checkCredential`: `valid` and `unknown` (the platform
 * could not be asked right now) are stored with that status through the login coordinator
 * and the attempt is `confirmed`; `expired` stores nothing, and the same cookies are not
 * asked about again until they change. Where the hint does not prove a login (a visitor has
 * the same cookies), `unknown` stores nothing either: it is asked again later, like a failed
 * check, and a window closed on it ends as `closed`. A failed export or check (the browser has not written
 * the cookies yet, a hiccup) is simply tried again later. When the user closes the window,
 * whatever it wrote is looked at once: a login is confirmed the same way, otherwise the
 * attempt is `closed`. `HOST_BROWSER_LOGIN_TTL_MS` after the start it is `expired`; it is
 * `cancelled` when the user cancels it, replaces it, the session that started it ends, the
 * coordinator cancels it (another login of the platform, removing it, suspending the user,
 * resetting every credential) or the server shuts down. Every terminal state closes the
 * browser and removes its profile; the browser is never ended before then, since ending it
 * loses the cookies it has not written yet.
 */
export class PlatformHostLoginService {
  private readonly options: PlatformHostLoginServiceOptions;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly slots = new Map<string, Slot>();
  /** The one unfinished attempt of the instance, if any. */
  private active: Attempt | undefined;
  private readonly closings = new Set<Promise<void>>();
  private closing = false;

  constructor(options: PlatformHostLoginServiceOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? monotonicFactory();
  }

  /** The platforms with an official login page. */
  get platforms(): Platform[] {
    return this.options.logins.map((login) => login.platform);
  }

  /**
   * Opens the platform's login page in the host browser. Resolves once the browser stayed up
   * through its launch; fails with `conflict.host_browser_unavailable` and its reason, or
   * `conflict.host_browser_busy` while another user's or platform's window is open. `session`
   * is the one that started the attempt; the login is stored only while it stays valid.
   */
  async start(principal: RequestPrincipal, session: LoginSessionGuard | null, platform: Platform): Promise<PlatformHostLoginAttemptDto> {
    const login = this.loginFor(platform);
    const owner = principal.userId;
    if (this.closing) {
      throw amberError("conflict", "the server is shutting down");
    }
    const replaced = this.active;
    if (replaced !== undefined && (replaced.owner !== owner || replaced.platform !== platform)) {
      throw amberError("conflict", "another host-browser login window is open", { code: "conflict.host_browser_busy" });
    }
    const availability = this.options.browser.availability();
    if (!availability.ok) {
      throw unavailable(availability.reason);
    }
    const attempt: Attempt = {
      id: this.newId(),
      owner,
      platform,
      login,
      expiresAt: this.now() + HOST_BROWSER_LOGIN_TTL_MS,
      guard: session,
      status: "waiting",
      reason: undefined,
      ticket: undefined,
      opened: Promise.resolve(undefined),
      session: undefined,
      baseline: undefined,
      rejected: undefined,
      checkedAt: undefined,
      timer: undefined,
      ticking: false,
      wakeAgain: false,
      abort: new AbortController(),
      closed: undefined,
    };
    // Claimed before anything is awaited, so a concurrent start sees this attempt.
    this.active = attempt;
    const key = slotKey(owner, platform);
    const previous = this.slots.get(key)?.current;
    this.slots.set(key, { current: attempt, ...(previous === undefined ? {} : { replacedId: previous.id }) });
    const replacedClosed = replaced === undefined ? undefined : this.finish(replaced, "cancelled");
    // Registering cancels any other login attempt of this user and platform, whatever its kind.
    attempt.ticket = this.options.accounts.coordinator.begin(owner, platform, { session, cancel: () => this.finish(attempt, "cancelled") });
    // The old window is gone before the new one opens.
    await replacedClosed;
    if (isOver(attempt)) {
      return this.dtoOf(attempt);
    }
    const opening = this.options.browser.open(attempt.id, login.loginUrl);
    attempt.opened = opening.then(
      (opened) => opened,
      () => undefined,
    );
    let browserSession: HostBrowserSession;
    try {
      browserSession = await opening;
    } catch (error) {
      const reason = reasonOf(error);
      void this.finish(attempt, "failed", reason ?? "launch_failed");
      throw reason === undefined ? unavailable("launch_failed") : error;
    }
    if (isOver(attempt)) {
      // Ended while launching; its terminal state closes the browser.
      return this.dtoOf(attempt);
    }
    attempt.session = browserSession;
    this.options.logger.info("host_login_started", { attemptId: attempt.id, platform });
    void browserSession.exited.then(() => this.wake(attempt));
    this.schedule(attempt, HOST_BROWSER_LOGIN_POLL_MS);
    return this.dtoOf(attempt);
  }

  /** The attempt's state; an unknown id, or another user's, is `not_found`. */
  status(principal: RequestPrincipal, platform: Platform, attemptId: string): PlatformHostLoginStatusDto {
    const slot = this.slots.get(slotKey(principal.userId, platform));
    if (slot !== undefined && slot.replacedId === attemptId) {
      return { status: "cancelled" };
    }
    const attempt = slot?.current;
    if (attempt === undefined || attempt.id !== attemptId) {
      throw amberError("not_found", "no such host-browser login attempt");
    }
    return attempt.status === "failed" && attempt.reason !== undefined ? { status: "failed", reason: attempt.reason } : { status: attempt.status };
  }

  /** Cancels the attempt and resolves once its browser is closed; an attempt already over stays as it is. */
  async cancel(principal: RequestPrincipal, platform: Platform, attemptId: string): Promise<void> {
    const slot = this.slots.get(slotKey(principal.userId, platform));
    if (slot !== undefined && slot.replacedId === attemptId) {
      return;
    }
    const attempt = slot?.current;
    if (attempt === undefined || attempt.id !== attemptId) {
      throw amberError("not_found", "no such host-browser login attempt");
    }
    await this.finish(attempt, "cancelled");
  }

  /** Shutdown: every attempt is cancelled; resolves once every browser is closed. Never rejects. */
  async close(): Promise<void> {
    this.closing = true;
    for (const slot of this.slots.values()) {
      void this.finish(slot.current, "cancelled");
    }
    while (this.closings.size > 0) {
      await Promise.all([...this.closings]);
    }
  }

  private schedule(attempt: Attempt, delayMs: number): void {
    clearTimeout(attempt.timer);
    attempt.timer = setTimeout(() => void this.tick(attempt), delayMs);
    attempt.timer.unref();
  }

  /** The browser exited: look at once instead of at the next poll. */
  private wake(attempt: Attempt): void {
    if (isOver(attempt)) {
      return;
    }
    if (attempt.ticking) {
      attempt.wakeAgain = true;
      return;
    }
    this.schedule(attempt, 0);
  }

  /** One step at a time: the next is scheduled only once this one is done. */
  private async tick(attempt: Attempt): Promise<void> {
    attempt.timer = undefined;
    if (isOver(attempt) || attempt.ticking) {
      return;
    }
    attempt.ticking = true;
    try {
      await this.step(attempt);
    } catch (error) {
      this.options.logger.warn("host_login_step_failed", { attemptId: attempt.id, platform: attempt.platform, code: codeOf(error) });
    } finally {
      attempt.ticking = false;
      if (!isOver(attempt)) {
        this.schedule(attempt, attempt.wakeAgain ? 0 : HOST_BROWSER_LOGIN_POLL_MS);
      }
      attempt.wakeAgain = false;
    }
  }

  private async step(attempt: Attempt): Promise<void> {
    const session = attempt.session;
    if (session === undefined) {
      return;
    }
    if (attempt.guard !== null && !attempt.guard.valid()) {
      void this.finish(attempt, "cancelled");
      return;
    }
    const now = this.now();
    if (now >= attempt.expiresAt) {
      void this.finish(attempt, "expired");
      return;
    }
    // Read before the snapshot: once exited, the snapshot holds everything it wrote.
    const exited = session.hasExited();
    const domains = this.domainsOf(attempt.platform);
    let snapshot: HostCookieMeta[] | undefined;
    try {
      snapshot = await session.cookieSnapshot(domains);
    } catch (error) {
      this.options.logger.warn("host_login_snapshot_failed", { attemptId: attempt.id, platform: attempt.platform, code: codeOf(error) });
    }
    if (isOver(attempt)) {
      return;
    }
    if (exited) {
      await this.settleExited(attempt, snapshot ?? [], domains);
      return;
    }
    if (snapshot === undefined) {
      return;
    }
    attempt.baseline ??= snapshot;
    if (!attempt.login.looksLoggedIn(snapshot, attempt.baseline)) {
      return;
    }
    const digest = digestOf(snapshot);
    if (digest === attempt.rejected || (attempt.checkedAt !== undefined && now - attempt.checkedAt < HOST_BROWSER_LOGIN_CHECK_INTERVAL_MS)) {
      return;
    }
    attempt.checkedAt = now;
    attempt.status = "checking";
    const outcome = await this.confirm(attempt, session, domains);
    if (isOver(attempt)) {
      return;
    }
    if (outcome === "saved") {
      void this.finish(attempt, "confirmed");
    } else if (outcome === "stale") {
      void this.finish(attempt, "cancelled");
    } else {
      attempt.status = "waiting";
      if (outcome === "rejected") {
        attempt.rejected = digest;
      }
    }
  }

  /**
   * The user closed the window: it wrote all its cookies on the way out. Anything that may
   * be a login (the hint, or any cookie that changed since the window opened) is checked once;
   * otherwise, or when the platform turns it down, the attempt is `closed`.
   */
  private async settleExited(attempt: Attempt, snapshot: readonly HostCookieMeta[], domains: readonly string[]): Promise<void> {
    const session = attempt.session;
    const baseline = attempt.baseline ?? [];
    const digest = digestOf(snapshot);
    const relevant = attempt.login.looksLoggedIn(snapshot, baseline) || digest !== digestOf(baseline);
    if (session === undefined || !relevant || digest === attempt.rejected) {
      void this.finish(attempt, "closed");
      return;
    }
    attempt.status = "checking";
    const outcome = await this.confirm(attempt, session, domains);
    if (!isOver(attempt)) {
      void this.finish(attempt, outcome === "saved" ? "confirmed" : outcome === "stale" ? "cancelled" : "closed");
    }
  }

  /**
   * Exports the profile's cookies of the platform, asks the platform about them and stores a
   * login it does not turn down. The exported text is a secret: it lives only in this call.
   */
  private async confirm(attempt: Attempt, session: HostBrowserSession, domains: readonly string[]): Promise<Confirmation> {
    const signal = attempt.abort.signal;
    const log = { attemptId: attempt.id, platform: attempt.platform };
    let cookies: string;
    try {
      cookies = canonicalPlatformCookies(await session.exportCookies(domains, signal), domains, this.now());
    } catch (error) {
      // Not written to disk yet, or nothing of the platform in it: there is no login to check yet.
      if (!signal.aborted) {
        this.options.logger.info("host_login_export_failed", { ...log, code: codeOf(error) });
      }
      return "retry";
    }
    const adapter = this.options.platforms.adapterFor(attempt.platform);
    if (adapter.checkCredential === undefined || isOver(attempt)) {
      return "retry";
    }
    let verdict: "valid" | "expired" | "unknown";
    try {
      // Adapters answer network trouble with `unknown`; a throw is unexpected and not a verdict.
      verdict = await adapter.checkCredential({ platform: attempt.platform, cookies: async () => cookies }, signal);
    } catch (error) {
      if (!signal.aborted) {
        this.options.logger.warn("host_login_check_failed", { ...log, code: codeOf(error) });
      }
      return "retry";
    }
    if (isOver(attempt) || attempt.ticket === undefined) {
      return "retry";
    }
    if (verdict === "expired") {
      this.options.logger.info("host_login_not_confirmed", log);
      return "rejected";
    }
    if (verdict === "unknown" && !attempt.login.hintProvesLogin) {
      // A visitor's cookies look the same: without a `valid` there is nothing to store yet.
      this.options.logger.info("host_login_unconfirmed", log);
      return "retry";
    }
    try {
      return this.options.accounts.saveAttemptLogin(attempt.ticket, cookies, verdict) ? "saved" : "stale";
    } catch (error) {
      this.options.logger.warn("host_login_save_failed", { ...log, code: codeOf(error) });
      return "retry";
    }
  }

  /** Enters a terminal state once: stops the polling, unregisters, closes the browser and removes its profile. */
  private finish(attempt: Attempt, status: TerminalStatus, reason?: HostBrowserUnavailableReason): Promise<void> {
    if (isOver(attempt)) {
      return attempt.closed ?? Promise.resolve();
    }
    attempt.status = status;
    attempt.reason = status === "failed" ? (reason ?? "launch_failed") : undefined;
    clearTimeout(attempt.timer);
    attempt.timer = undefined;
    attempt.abort.abort();
    if (attempt.ticket !== undefined) {
      this.options.accounts.coordinator.finish(attempt.ticket);
    }
    if (this.active === attempt) {
      this.active = undefined;
    }
    this.options.logger.info("host_login_ended", { attemptId: attempt.id, platform: attempt.platform, status, ...(attempt.reason === undefined ? {} : { reason: attempt.reason }) });
    const closed = attempt.opened
      .then((session) => session?.close())
      .catch((error: unknown) => {
        this.options.logger.warn("host_login_close_failed", { attemptId: attempt.id, platform: attempt.platform, code: codeOf(error) });
      });
    attempt.closed = closed;
    this.closings.add(closed);
    void closed.finally(() => this.closings.delete(closed));
    return closed;
  }

  private dtoOf(attempt: Attempt): PlatformHostLoginAttemptDto {
    return { attemptId: attempt.id, expiresAt: attempt.expiresAt };
  }

  private domainsOf(platform: Platform): readonly string[] {
    const domains = this.options.platforms.adapterFor(platform).cookieDomains;
    if (domains === undefined) {
      throw amberError("not_found", "this platform has no login");
    }
    return domains;
  }

  private loginFor(platform: Platform): PlatformHostLogin {
    const login = this.options.logins.find((candidate) => candidate.platform === platform);
    if (login === undefined) {
      throw amberError("not_found", "this platform has no host-browser login");
    }
    return login;
  }
}

function slotKey(owner: string, platform: Platform): string {
  return `${owner}\u0000${platform}`;
}
