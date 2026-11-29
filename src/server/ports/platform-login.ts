import type { Platform } from "../domain/platform.ts";
import type { HostCookieMeta } from "./host-browser.ts";

/** What the platform says about a QR code; `confirmed` carries the login it handed over. */
export type QrPollResult =
  | { status: "pending" | "scanned" | "expired" }
  | {
      status: "confirmed";
      /** The login as canonical Netscape cookies.txt, filtered to the platform's domains. */
      cookies: string;
    };

export interface QrLoginTicket {
  /** The content of the QR code shown to the user. */
  qrUrl: string;
  /** Adapter-private handle for polling; a short-lived login token, never logged. */
  key: string;
  /** Unix ms when the platform says the code lapses, if it says so. */
  expiresAt?: number;
}

/**
 * Obtaining a platform login by QR code. Kept apart from
 * `PlatformSourceAdapter`, which never learns how a login was obtained. Errors use the
 * source error classes (`source_unreachable`, `platform_blocked`).
 */
export interface PlatformQrLogin {
  readonly platform: Platform;
  start(signal: AbortSignal): Promise<QrLoginTicket>;
  poll(key: string, signal: AbortSignal): Promise<QrPollResult>;
}

/**
 * Logging in on a platform's official page in a browser the user drives (the host browser in
 * server mode). The user logs in however the page offers; Amber only watches the profile's
 * cookies. `looksLoggedIn` is a cheap hint read from cookie names and ciphertext digests; the
 * login counts only after the platform's `checkCredential` confirms it.
 */
export interface PlatformHostLogin {
  readonly platform: Platform;
  /** The official login page; a constant of the adapter, never taken from a request. */
  readonly loginUrl: string;
  /**
   * Whether a snapshot that `looksLoggedIn` can only come from a real login (bilibili's
   * `SESSDATA` and `bili_jct`). When false (xiaohongshu hands visitors a `web_session` too), a
   * check the platform cannot answer (`unknown`) proves nothing and the cookies are not stored.
   */
  readonly hintProvesLogin: boolean;
  /**
   * Whether `current` looks like a finished login. `baseline` is the first snapshot taken
   * after the window opened (what a visitor already has), so a cookie a visitor also gets can
   * count only once it changes.
   */
  looksLoggedIn(current: readonly HostCookieMeta[], baseline: readonly HostCookieMeta[]): boolean;
}
