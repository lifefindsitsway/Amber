import { isIP } from "node:net";
import { OUTBOUND_MAX_REDIRECTS } from "../../../shared/defaults.ts";
import type { RefinedErrorCode } from "../../../shared/errors.ts";
import { amberError } from "../../domain/errors.ts";
import type { OutboundHttpClient, OutboundResponse } from "../../ports/outbound-http.ts";

/**
 * Request rules every fetch of a platform media file follows, whether it is downloaded to a
 * cache or relayed to the player: which URLs may be requested, how redirects are walked, and
 * how a range answer is read.
 */

/** Which hosts a media request and every one of its redirect hops may reach. */
export interface MediaRequestHosts {
  /** Host names matched at a domain boundary (`xhscdn.com` admits `sns-video-bd.xhscdn.com`, not `evilxhscdn.com`). */
  allowedHosts: readonly string[];
  /**
   * The calling adapter's own `trustedHosts`, sent with every hop: only a hop whose host is on
   * it may go through the configured proxy.
   */
  trustedHosts: readonly string[];
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/** Credentials meant for one origin never follow a redirect to another. */
const CROSS_ORIGIN_DROPPED = new Set(["authorization", "proxy-authorization"]);

/**
 * Sends one GET and follows its redirects by hand, every hop checked against the allowed
 * hosts before it is requested. Every request is `publicOnly` and `redirect: "manual"`.
 */
export async function walk(
  http: OutboundHttpClient,
  first: URL,
  request: MediaRequestHosts,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<OutboundResponse> {
  return (await walkTo(http, first, request, headers, signal)).response;
}

/** `walk`, also naming the URL that answered, so later requests can go straight to it. */
export async function walkTo(
  http: OutboundHttpClient,
  first: URL,
  request: MediaRequestHosts,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<{ response: OutboundResponse; url: URL }> {
  const { allowedHosts, trustedHosts } = request;
  let url = first;
  let hopHeaders = headers;
  for (let redirects = 0; ; redirects++) {
    const response = await http.request({ url: url.toString(), method: "GET", headers: hopHeaders, signal, redirect: "manual", publicOnly: true, trustedHosts });
    const location = response.headers.get("location");
    if (!REDIRECT_STATUSES.has(response.status) || location === undefined) {
      return { response, url };
    }
    await discard(response);
    if (redirects >= OUTBOUND_MAX_REDIRECTS) {
      throw blocked("network_blocked_by_policy.redirect", `media request redirected more than ${OUTBOUND_MAX_REDIRECTS} times`);
    }
    let next: URL | undefined;
    try {
      // An absolute location is judged as written, so an explicit port is seen before URL parsing drops a default one.
      const target = /^[a-z][a-z0-9+.-]*:/iu.test(location.trim()) ? location.trim() : new URL(location, url).toString();
      next = admitUrl(target, allowedHosts);
    } catch {
      next = undefined;
    }
    if (next === undefined) {
      throw blocked("network_blocked_by_policy.redirect", "media request redirected off the allowed hosts");
    }
    if (next.origin !== url.origin) {
      hopHeaders = Object.fromEntries(Object.entries(hopHeaders).filter(([name]) => !CROSS_ORIGIN_DROPPED.has(name.toLowerCase())));
    }
    url = next;
  }
}

/**
 * The URL when it may be requested: https, no user info, no explicit port, a host name (not an
 * address) equal to an allowed host or below it at a label boundary.
 */
export function admitUrl(text: string, allowedHosts: readonly string[]): URL | undefined {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "" || /^https:\/\/[^/?#]*:\d*(?:[/?#]|$)/iu.test(text.trim())) {
    return undefined;
  }
  const host = url.hostname.toLowerCase();
  if (host.startsWith("[") || isIP(host) !== 0) {
    return undefined;
  }
  const allowed = allowedHosts.some((entry) => {
    const name = entry.toLowerCase();
    return name !== "" && (host === name || host.endsWith(`.${name}`));
  });
  return allowed ? url : undefined;
}

/** `bytes <start>-<end>/<total>` with a known total; anything else is unusable. */
export function parseContentRange(value: string | undefined): { start: number; end: number; total: number } | undefined {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/u.exec(value?.trim() ?? "");
  if (match === null) {
    return undefined;
  }
  const [start, end, total] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (![start, end, total].every(Number.isSafeInteger) || start > end || end >= total) {
    return undefined;
  }
  return { start, end, total };
}

/** A strong entity tag as sent; weak (`W/`) or malformed tags cannot validate a resume. */
export function strongEtag(value: string | undefined): string | undefined {
  const tag = value?.trim();
  return tag !== undefined && /^"[^"]*"$/u.test(tag) ? tag : undefined;
}

/** A refusal by the outbound policy, with its refined code when there is one. */
export function blocked(code: RefinedErrorCode | undefined, message: string) {
  return amberError("network_blocked_by_policy", message, code === undefined ? {} : { code });
}

/** Drops a redirect's body unread; its connection is not reused. */
async function discard(response: OutboundResponse): Promise<void> {
  if (response.destroy !== undefined) {
    response.destroy();
    return;
  }
  const iterator = response.body[Symbol.asyncIterator]();
  try {
    const first = await iterator.next();
    if (first.done !== true) {
      await iterator.return?.();
    }
  } catch {
    // A broken redirect body does not matter; the next hop is a new request.
  }
}
