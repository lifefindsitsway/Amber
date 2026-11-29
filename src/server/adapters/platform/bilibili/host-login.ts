import { cookieDomainMatches } from "../../../domain/platform-cookie.ts";
import type { HostCookieMeta } from "../../../ports/host-browser.ts";
import type { PlatformHostLogin } from "../../../ports/platform-login.ts";
import { BILIBILI_COOKIE_DOMAINS } from "./index.ts";

/** bilibili's own login page: password, SMS code or QR code, whatever the user picks there. */
const LOGIN_URL = "https://passport.bilibili.com/login";
/** The session cookie and its CSRF companion: bilibili sets both once a login completes, and no visitor has them. */
const LOGIN_COOKIES = ["SESSDATA", "bili_jct"] as const;

export interface BilibiliHostLoginOptions {
  now?: () => number;
}

/**
 * Logging in to bilibili on passport.bilibili.com in the host browser. A finished login shows
 * as `SESSDATA` and `bili_jct` on a bilibili host, neither expired; the baseline does not
 * matter because a visitor never gets them.
 */
export class BilibiliHostLogin implements PlatformHostLogin {
  readonly platform = "bilibili" as const;
  readonly loginUrl = LOGIN_URL;
  readonly hintProvesLogin = true;
  private readonly now: () => number;

  constructor(options: BilibiliHostLoginOptions = {}) {
    this.now = options.now ?? Date.now;
  }

  looksLoggedIn(current: readonly HostCookieMeta[], _baseline: readonly HostCookieMeta[]): boolean {
    const now = this.now();
    return LOGIN_COOKIES.every((name) =>
      current.some(
        (cookie) => cookie.name === name && cookieDomainMatches(cookie.host, BILIBILI_COOKIE_DOMAINS) && (cookie.expiresAt === undefined || cookie.expiresAt > now),
      ),
    );
  }
}
