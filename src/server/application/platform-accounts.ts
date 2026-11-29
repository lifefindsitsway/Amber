import { monotonicFactory } from "ulid";
import { PLATFORM_COOKIE_BROWSER_DEFAULT } from "../../shared/defaults.ts";
import type { PlatformAccountDto, PlatformAccountListDto, PlatformCheckDto, PlatformLoginMethodsDto } from "../../shared/dto/platform-account.ts";
import type { PlatformAccountStatus } from "../../shared/enums.ts";
import { AmberError, amberError } from "../domain/errors.ts";
import { canonicalPlatformCookies } from "../domain/platform-cookie.ts";
import type { Platform } from "../domain/platform.ts";
import { LOGIN_PLATFORMS } from "../../shared/platforms.ts";
import type { PlatformAccount } from "../domain/provider-profile.ts";
import type { CookieBrowser } from "../domain/runtime-support.ts";
import type { RequestPrincipal } from "../domain/user.ts";
import type { PlatformCredential } from "../ports/platform-source.ts";
import type { Repository, RepositoryScope } from "../ports/repository.ts";
import type { SecretStore } from "../ports/secret-store.ts";
import { PlatformLoginCoordinator, type LoginSessionGuard, type LoginTicket } from "./platform-login-coordinator.ts";
import type { PlatformRegistry } from "./platforms.ts";

export interface PlatformAccountServiceOptions {
  repository: Repository;
  secrets: SecretStore;
  platforms: PlatformRegistry;
  /**
   * Serializes every login write of the process; the QR login, the host-browser login and the
   * administration share it. One of its own when absent (a service used on its own).
   */
  coordinator?: PlatformLoginCoordinator;
  /**
   * Platforms whose candidate logins prove nothing by themselves (a visitor gets the same
   * cookies): confirming one needs the platform to say `valid`, and `unknown` stores nothing.
   */
  confirmRequiresValid?: readonly Platform[];
  now?: () => number;
  newId?: () => string;
}

/**
 * The user's platform logins. A cookie is stored only as a
 * Secret envelope in its canonical Netscape form, filtered to the platform's domains;
 * each `(userId, platform)` has one account and a new cookie replaces the old Secret
 * atomically. Nothing here ever returns or logs the cookie. Every write of a login goes
 * through the `PlatformLoginCoordinator`, so a late result of an attempt never lands on a
 * login that replaced it or after the login was removed.
 */
export class PlatformAccountService {
  /** The process's login write coordinator, shared with the services that log in in the background. */
  readonly coordinator: PlatformLoginCoordinator;
  private readonly options: PlatformAccountServiceOptions;
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(options: PlatformAccountServiceOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? monotonicFactory();
    this.coordinator = options.coordinator ?? new PlatformLoginCoordinator({ repository: options.repository });
  }

  /** The accounts and the login methods the caller's request may use, which only the API layer knows. */
  list(principal: RequestPrincipal, methods: PlatformLoginMethodsDto): PlatformAccountListDto {
    const owner = principal.userId;
    return this.options.repository.withTransaction((scope) => ({
      accounts: LOGIN_PLATFORMS.map((platform) => this.dto(owner, platform, scope.platformAccounts.get(owner, platform))),
      methods,
    }));
  }

  /** `PUT cookies`: stored with status `unknown`; checking is a separate, explicit action. */
  putCookies(principal: RequestPrincipal, platform: Platform, value: string): PlatformAccountDto {
    const owner = principal.userId;
    const cookies = canonicalPlatformCookies(value, this.cookieDomainsOf(platform), this.now());
    return this.coordinator.directWrite(owner, platform, (scope) => this.write(scope, owner, platform, cookies, "unknown"));
  }

  /**
   * `PUT cookies` with `confirm`: a candidate login from a login window, checked with the
   * platform before anything is stored. `valid` and `unknown` (the platform could not be asked
   * right now) are stored with that status; `expired`, the platform treating it as not logged
   * in, stores nothing and leaves an existing login as it was (`conflict.login_not_confirmed`).
   * On a platform of `confirmRequiresValid`, whose candidate cookies a visitor has too,
   * `unknown` is refused the same way. Like every write that waits on the platform first, it
   * goes through `whileRegistered`.
   */
  async confirmCookies(
    principal: RequestPrincipal,
    platform: Platform,
    value: string,
    signal: AbortSignal,
    session: LoginSessionGuard | null = null,
  ): Promise<PlatformAccountDto> {
    const owner = principal.userId;
    const cookies = canonicalPlatformCookies(value, this.cookieDomainsOf(platform), this.now());
    const adapter = this.options.platforms.adapterFor(platform);
    const checkCredential = adapter.checkCredential?.bind(adapter);
    if (checkCredential === undefined) {
      throw amberError("not_found", "this platform has no login");
    }
    return this.whileRegistered(owner, platform, session, signal, async (bounded) => {
      const status = await checkCredential({ platform, cookies: async () => cookies }, bounded);
      if (status === "expired" || (status === "unknown" && this.options.confirmRequiresValid?.includes(platform) === true)) {
        throw amberError("conflict", "the platform did not confirm the login", { code: "conflict.login_not_confirmed" });
      }
      return { cookies, status };
    });
  }

  /**
   * A write that first waits on something outside (the platform, a browser export) is
   * registered with the coordinator for that wait, like a background attempt: it cancels the
   * pair's other unfinished attempts, and its result is written only if, in the writing
   * transaction, nothing removed or replaced the login meanwhile, the user is still active and
   * `session` (the request's) is still valid. Otherwise nothing is written and the call fails
   * with `conflict`. Being replaced also aborts the wait.
   */
  private async whileRegistered(
    owner: string,
    platform: Platform,
    session: LoginSessionGuard | null,
    signal: AbortSignal,
    obtain: (signal: AbortSignal) => Promise<{ cookies: string; status: PlatformAccountStatus }>,
  ): Promise<PlatformAccountDto> {
    const replaced = new AbortController();
    const ticket = this.coordinator.begin(owner, platform, { session, cancel: () => replaced.abort() });
    const superseded = () => amberError("conflict", "the login was removed or replaced while it was being obtained");
    try {
      let obtained: { cookies: string; status: PlatformAccountStatus };
      try {
        obtained = await obtain(AbortSignal.any([signal, replaced.signal]));
      } catch (error) {
        if (replaced.signal.aborted && !signal.aborted) {
          throw superseded();
        }
        throw error;
      }
      const committed = this.coordinator.commit(ticket, (scope) => this.write(scope, owner, platform, obtained.cookies, obtained.status));
      if (!committed.ok) {
        throw superseded();
      }
      return committed.value;
    } finally {
      this.coordinator.finish(ticket);
    }
  }

  /**
   * A login a background attempt obtained (a confirmed QR code, a login window the platform
   * confirmed): `valid` is known to work as of now, `unknown` could not be confirmed yet.
   * Written only while `ticket` is current; false means something replaced the attempt and
   * nothing was stored.
   */
  saveAttemptLogin(ticket: LoginTicket, cookies: string, status: "valid" | "unknown"): boolean {
    const { owner, platform } = ticket;
    const canonical = canonicalPlatformCookies(cookies, this.cookieDomainsOf(platform), this.now());
    return this.coordinator.commit(ticket, (scope) => {
      this.write(scope, owner, platform, canonical, status);
    }).ok;
  }

  /**
   * Stores canonical cookies, replacing any previous Secret atomically: `valid` records this
   * moment as `checkedAt`, `unknown` clears it.
   */
  private write(scope: RepositoryScope, owner: string, platform: Platform, cookies: string, status: PlatformAccountStatus): PlatformAccountDto {
    const checkedAt = status === "unknown" ? undefined : this.now();
    const existing = scope.platformAccounts.get(owner, platform);
    if (existing === undefined) {
      const credentialRef = this.options.secrets.store(owner, cookies);
      scope.platformAccounts.insert({ id: this.newId(), userId: owner, platform, credentialRef, status, ...(checkedAt === undefined ? {} : { checkedAt }) });
    } else {
      this.options.secrets.replace(owner, existing.credentialRef, cookies);
      scope.platformAccounts.setStatus(owner, platform, status, checkedAt);
    }
    return this.dto(owner, platform, scope.platformAccounts.get(owner, platform));
  }

  /**
   * The platform refused a request made with this login as not logged in (`auth_required`):
   * the account is `expired` until the user logs in again. Nothing happens without an account.
   */
  markExpired(ownerUserId: string, platform: Platform): void {
    const checkedAt = this.now();
    this.options.repository.withTransaction((scope) => {
      if (scope.platformAccounts.get(ownerUserId, platform) !== undefined) {
        scope.platformAccounts.setStatus(ownerUserId, platform, "expired", checkedAt);
      }
    });
  }

  /**
   * `POST check`: `valid` / `expired` are recorded; `unknown` (network or transient
   * platform trouble) leaves the stored status alone so nobody is told to log in again
   * for a hiccup. A login replaced or removed while the platform was answering keeps its own
   * status: the verdict is about the old one, and is only returned.
   */
  async check(principal: RequestPrincipal, platform: Platform, signal: AbortSignal): Promise<PlatformCheckDto> {
    const owner = principal.userId;
    const mark = this.coordinator.observe(owner, platform);
    const credential = this.credentialFor(owner, platform);
    if (credential === undefined) {
      throw amberError("not_found", "no account for this platform");
    }
    const adapter = this.options.platforms.adapterFor(platform);
    if (adapter.checkCredential === undefined) {
      throw amberError("not_found", "this platform has no login");
    }
    const status = await adapter.checkCredential(credential, signal);
    if (status !== "unknown") {
      const checkedAt = this.now();
      this.coordinator.writeIfCurrent(mark, (scope) => {
        if (scope.platformAccounts.get(owner, platform) !== undefined) {
          scope.platformAccounts.setStatus(owner, platform, status, checkedAt);
        }
      });
    }
    return { status };
  }

  /**
   * `POST /api/platform-accounts/:platform/import-browser`:
   * the browser named, else the user's `platformCookieBrowser`, else
   * `PLATFORM_COOKIE_BROWSER_DEFAULT`; the adapter's export is filtered to `cookieDomains`
   * and stored like `PUT cookies`, through `whileRegistered`. Fails with
   * `browser_cookies_unavailable`.
   */
  async importFromBrowser(
    principal: RequestPrincipal,
    platform: Platform,
    browser: CookieBrowser | undefined,
    signal: AbortSignal,
    session: LoginSessionGuard | null = null,
  ): Promise<PlatformAccountDto> {
    const owner = principal.userId;
    const adapter = this.options.platforms.adapterFor(platform);
    if (adapter.importBrowserCookies === undefined) {
      throw amberError("not_found", "this platform cannot read its login from a browser");
    }
    const chosen =
      browser ??
      this.options.repository.withTransaction((scope) => scope.userSettings.get(owner))?.platformCookieBrowser ??
      PLATFORM_COOKIE_BROWSER_DEFAULT;
    const importBrowserCookies = adapter.importBrowserCookies.bind(adapter);
    const domains = this.cookieDomainsOf(platform);
    return this.whileRegistered(owner, platform, session, signal, async (bounded) => {
      // The export holds every site's cookies of that browser profile; only the platform's
      // own domains are kept, and the unfiltered text goes nowhere else.
      const exported = await importBrowserCookies(chosen, bounded);
      try {
        return { cookies: canonicalPlatformCookies(exported, domains, this.now()), status: "unknown" };
      } catch (error) {
        // Nothing of the platform in the profile means the user is not logged in there: to
        // the user that is the same "could not read the login" as an unreadable profile.
        if (error instanceof AmberError && error.appError.class === "invalid_request") {
          throw amberError("browser_cookies_unavailable", "the browser profile holds no usable login for this platform");
        }
        throw error;
      }
    });
  }

  /**
   * Removes the account and, through the schema trigger, its Secret. Login attempts of the
   * platform in progress end too, whether or not an account existed: the user asked for no login.
   */
  delete(principal: RequestPrincipal, platform: Platform): void {
    const owner = principal.userId;
    const deleted = this.coordinator.directWrite(owner, platform, (scope) => scope.platformAccounts.delete(owner, platform));
    if (!deleted) {
      throw amberError("not_found", "no account for this platform");
    }
  }

  /**
   * The login handed to adapters: the Secret is decrypted only when an adapter actually
   * asks for the cookies, and the plaintext lives only in that call.
   */
  credentialFor(ownerUserId: string, platform: Platform): PlatformCredential | undefined {
    const account = this.options.repository.withTransaction((scope) => scope.platformAccounts.get(ownerUserId, platform));
    if (account === undefined) {
      return undefined;
    }
    const secrets = this.options.secrets;
    return {
      platform,
      cookies: async () => secrets.reveal(ownerUserId, account.credentialRef),
    };
  }

  /** The platform's cookie domains; a platform without login support has no account at all. */
  private cookieDomainsOf(platform: Platform): readonly string[] {
    const domains = this.options.platforms.adapterFor(platform).cookieDomains;
    if (domains === undefined) {
      throw amberError("not_found", "this platform has no login");
    }
    return domains;
  }

  private dto(owner: string, platform: Platform, account: PlatformAccount | undefined): PlatformAccountDto {
    const credentialStatus = this.options.secrets.status(owner, account?.credentialRef);
    return {
      platform,
      credentialStatus,
      hasCredential: credentialStatus !== "missing",
      ...(account === undefined ? {} : { status: account.status }),
      ...(account?.checkedAt === undefined ? {} : { checkedAt: account.checkedAt }),
    };
  }
}
