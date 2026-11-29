import type { HostBrowserUnavailableReason } from "../../shared/enums.ts";

/** Whether a host browser can be launched at all; `launch_failed` is only known after trying. */
export type HostBrowserAvailability = { ok: true } | { ok: false; reason: Exclude<HostBrowserUnavailableReason, "launch_failed"> };

/**
 * One cookie of the login profile as stored on disk, without its value. The value is
 * encrypted in the store and is never decrypted to build this: `cipherDigest` (hex SHA-256 of
 * the stored ciphertext) only tells whether it changed.
 */
export interface HostCookieMeta {
  readonly name: string;
  /** The cookie's host as stored, e.g. `.bilibili.com`. */
  readonly host: string;
  readonly cipherDigest: string;
  /** Unix ms; absent for a session cookie. */
  readonly expiresAt?: number;
}

/**
 * A browser window the user logs into, running with a fresh profile of its own. The profile
 * outlives the process until `close()`, so cookies written when the user closes the window can
 * still be read and exported.
 */
export interface HostBrowserSession {
  /**
   * The cookies currently on disk whose host lies within one of `domains` (dot-boundary
   * match). Empty while the store does not exist yet. A running browser writes its cookies to
   * disk in batches, so a login may take a while to show up; an exited one has written them all.
   */
  cookieSnapshot(domains: readonly string[]): Promise<HostCookieMeta[]>;
  /**
   * The profile's cookies of `domains` as Netscape cookies.txt. A secret: kept in memory by
   * the caller just long enough to check and store it. Fails with `browser_cookies_unavailable`.
   */
  exportCookies(domains: readonly string[], signal: AbortSignal): Promise<string>;
  /** Settles once the browser's process group is gone: the user closed it, it crashed, or `close()` ended it. */
  readonly exited: Promise<void>;
  hasExited(): boolean;
  /**
   * Ends the process group (SIGTERM, then SIGKILL after `HOST_BROWSER_TERMINATE_GRACE_MS`)
   * and removes the profile. Idempotent and never throws; a profile that cannot be removed is
   * left for `sweep()`. Ending a running browser loses cookies it has not written yet, so a
   * caller ends it only once the login is stored or the attempt is over.
   */
  close(): Promise<void>;
}

/**
 * The browser installed on the machine running Amber, used as a login window for a
 * platform's official page in server mode. Launched like a user would launch it: no remote
 * debugging port or pipe, sandbox on, a fresh 0700 profile per attempt, a minimal environment.
 */
export interface HostBrowser {
  availability(): HostBrowserAvailability;
  /**
   * Opens `url` in a new window with a fresh profile named after `attemptId`. Resolves once
   * the browser has stayed up for `HOST_BROWSER_LAUNCH_GRACE_MS`. Fails with
   * `conflict.host_browser_unavailable` and its `reason`.
   */
  open(attemptId: string, url: string): Promise<HostBrowserSession>;
  /** Start-up: removes profiles a previous run left behind (attempt-id-named directories only, never following links). */
  sweep(): Promise<void>;
}
