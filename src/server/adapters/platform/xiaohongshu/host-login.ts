import { cookieDomainMatches } from "../../../domain/platform-cookie.ts";
import type { HostCookieMeta } from "../../../ports/host-browser.ts";
import type { PlatformHostLogin } from "../../../ports/platform-login.ts";
import { HOME_PAGE, XIAOHONGSHU_COOKIE_DOMAINS } from "./index.ts";

/** The session cookie. A visitor gets one too, and logging in replaces it with a new value. */
const SESSION_COOKIE = "web_session";

/**
 * Logging in to Xiaohongshu on its desktop site in the host browser: the home feed opens its
 * login dialog (QR code, or phone number and SMS code) for a visitor. Because a visitor already
 * holds a `web_session`, only one that is new or whose ciphertext differs from the baseline
 * hints at a login; whether it is one, rather than a renewed visitor session, is for
 * `checkCredential` to say.
 */
export class XiaohongshuHostLogin implements PlatformHostLogin {
  readonly platform = "xiaohongshu" as const;
  readonly loginUrl = HOME_PAGE;
  /** A visitor holds a `web_session` too: only the platform saying `valid` proves a login. */
  readonly hintProvesLogin = false;

  looksLoggedIn(current: readonly HostCookieMeta[], baseline: readonly HostCookieMeta[]): boolean {
    const before = new Set(baseline.filter(isSessionCookie).map((cookie) => cookie.cipherDigest));
    return current.some((cookie) => isSessionCookie(cookie) && !before.has(cookie.cipherDigest));
  }
}

function isSessionCookie(cookie: HostCookieMeta): boolean {
  return cookie.name === SESSION_COOKIE && cookieDomainMatches(cookie.host, XIAOHONGSHU_COOKIE_DOMAINS);
}
