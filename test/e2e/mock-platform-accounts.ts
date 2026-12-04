import type { Page, Route } from "@playwright/test";
import {
  platformAccountDtoSchema,
  platformAccountListDtoSchema,
  platformHostLoginAttemptDtoSchema,
  platformHostLoginStatusDtoSchema,
  type PlatformAccountDto,
  type PlatformLoginMethodsDto,
} from "../../src/shared/dto/platform-account.ts";
import type { HostBrowserUnavailableReason, HostLoginStatus } from "../../src/shared/enums.ts";
import { ERROR_CLASS_DEFAULTS, errorResponseSchema } from "../../src/shared/errors.ts";

/** A server opened on the machine it runs on, with the host-browser switch on, by a member. */
export const SAME_MACHINE: PlatformLoginMethodsDto = { hostLogin: ["bilibili", "xiaohongshu"], browserCookies: [], qrLogin: ["bilibili"] };

export interface PlatformAccountsMockOptions {
  methods: PlatformLoginMethodsDto;
  /** How starting the official-page login is answered: an attempt (default) or one of the refusals. */
  hostStart?: "ok" | "busy" | "remote" | HostBrowserUnavailableReason;
  /** What the attempt reports, one per poll; the last one repeats. A `confirmed` stores a valid login. */
  hostStatuses?: HostLoginStatus[];
  /** Platforms that start with a login confirmed a moment ago (so opening the page checks nothing). */
  loggedIn?: readonly (typeof LOGIN_PLATFORMS)[number][];
}

export interface PlatformAccountsMock {
  /** Every request to the login routes, in order (`METHOD /path`). */
  requests: string[];
}

const LOGIN_PLATFORMS = ["bilibili", "youtube", "xiaohongshu"] as const;

/**
 * The platform accounts list and the official-page login routes, for a server whose login
 * methods the test chooses. Registered after the main backend fake, so it answers these routes
 * first; the main fake still answers the rest (settings, version, …).
 */
export async function installPlatformAccountsMock(page: Page, options: PlatformAccountsMockOptions): Promise<PlatformAccountsMock> {
  const requests: string[] = [];
  const accounts = new Map<string, PlatformAccountDto>(LOGIN_PLATFORMS.map((platform) => [platform, platformAccountDtoSchema.parse({ platform, credentialStatus: "missing", hasCredential: false })]));
  for (const platform of options.loggedIn ?? []) {
    accounts.set(platform, platformAccountDtoSchema.parse({ platform, credentialStatus: "configured", hasCredential: true, status: "valid", checkedAt: Date.now() }));
  }
  const statuses = [...(options.hostStatuses ?? ["waiting"])];
  const json = (route: Route, status: number, body?: unknown) =>
    route.fulfill({ status, contentType: "application/json", ...(body === undefined ? {} : { body: JSON.stringify(body) }) }).catch(() => undefined);
  const refuse = (route: Route, status: number, errorClass: "conflict" | "forbidden", code: string, details?: Record<string, unknown>) =>
    json(
      route,
      status,
      errorResponseSchema.parse({ error: { class: errorClass, code, retryDisposition: ERROR_CLASS_DEFAULTS[errorClass].retryDisposition ?? "never", userMessage: "", ...(details === undefined ? {} : { details }) } }),
    );

  await page.route(/\/api\/platform-accounts(\/|$|\?)/, async (route: Route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    if (path === "/api/platform-accounts" && method === "GET") {
      return json(route, 200, platformAccountListDtoSchema.parse({ accounts: [...accounts.values()], methods: options.methods }));
    }
    const host = /^\/api\/platform-accounts\/(bilibili|xiaohongshu)\/host-login(?:\/([^/]+))?$/u.exec(path);
    if (host === null) return route.fallback();
    requests.push(`${method} ${path}`);
    const [, platform, attemptId] = host;
    if (attemptId === undefined && method === "POST") {
      const start = options.hostStart ?? "ok";
      if (start === "busy") return refuse(route, 409, "conflict", "conflict.host_browser_busy");
      if (start === "remote") return refuse(route, 403, "forbidden", "forbidden.remote_client");
      if (start !== "ok") return refuse(route, 409, "conflict", "conflict.host_browser_unavailable", { reason: start });
      return json(route, 200, platformHostLoginAttemptDtoSchema.parse({ attemptId: `${platform ?? ""}-attempt`, expiresAt: Date.now() + 600_000 }));
    }
    if (attemptId !== undefined && method === "GET") {
      const status = (statuses.length > 1 ? statuses.shift() : statuses[0]) ?? "waiting";
      if (status === "confirmed" && platform !== undefined) {
        accounts.set(platform, platformAccountDtoSchema.parse({ platform, credentialStatus: "configured", hasCredential: true, status: "valid", checkedAt: Date.now() }));
      }
      return json(route, 200, platformHostLoginStatusDtoSchema.parse({ status }));
    }
    if (attemptId !== undefined && method === "DELETE") return route.fulfill({ status: 204 }).catch(() => undefined);
    return route.fallback();
  });
  return { requests };
}
