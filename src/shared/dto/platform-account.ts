import { z } from "zod";
import { COOKIE_BROWSERS } from "./settings.ts";
import {
  CREDENTIAL_STATUSES,
  HOST_BROWSER_UNAVAILABLE_REASONS,
  HOST_LOGIN_STATUSES,
  PLATFORM_ACCOUNT_STATUSES,
  PLATFORM_QR_STATUSES,
  PLATFORMS,
} from "../enums.ts";

/**
 * One row per supported platform, whether or not an account exists.
 * The cookie never appears in a DTO; `hasCredential` is derived from `credentialStatus`.
 */
export const platformAccountDtoSchema = z.object({
  platform: z.enum(PLATFORMS),
  credentialStatus: z.enum(CREDENTIAL_STATUSES),
  hasCredential: z.boolean(),
  status: z.enum(PLATFORM_ACCOUNT_STATUSES).exactOptional(),
  checkedAt: z.number().int().nonnegative().exactOptional(),
});
export type PlatformAccountDto = z.infer<typeof platformAccountDtoSchema>;

/**
 * The login methods this request may use, each as the platforms offering it. Computed per
 * request (mode, deployment switch, same-machine request, role), so a remote visitor of the
 * same server still sees QR login. The desktop client's own login windows are not listed here:
 * the web app learns of them from the desktop bridge.
 */
export const platformLoginMethodsDtoSchema = z.object({
  /** Official login page in a browser on the machine running Amber. */
  hostLogin: z.array(z.enum(PLATFORMS)),
  /** Reading an existing login from a browser profile on that machine. */
  browserCookies: z.array(z.enum(PLATFORMS)),
  /** Server-side QR code login. */
  qrLogin: z.array(z.enum(PLATFORMS)),
});
export type PlatformLoginMethodsDto = z.infer<typeof platformLoginMethodsDtoSchema>;

export const platformAccountListDtoSchema = z.object({ accounts: z.array(platformAccountDtoSchema), methods: platformLoginMethodsDtoSchema });
export type PlatformAccountListDto = z.infer<typeof platformAccountListDtoSchema>;

export const platformCheckDtoSchema = z.object({ status: z.enum(PLATFORM_ACCOUNT_STATUSES) });
export type PlatformCheckDto = z.infer<typeof platformCheckDtoSchema>;

/**
 * A QR login attempt (server mode). `qrUrl` is what the code encodes; it is a short-lived
 * login token, so it is shown to its owner only and never logged.
 */
export const platformQrAttemptDtoSchema = z.object({
  attemptId: z.string().min(1),
  qrUrl: z.string().min(1),
  expiresAt: z.number().int().nonnegative(),
});
export type PlatformQrAttemptDto = z.infer<typeof platformQrAttemptDtoSchema>;

export const platformQrStatusDtoSchema = z.object({ status: z.enum(PLATFORM_QR_STATUSES) });
export type PlatformQrStatusDto = z.infer<typeof platformQrStatusDtoSchema>;

/** `POST /api/platform-accounts/:platform/host-login`: the attempt the waiting dialog polls. */
export const platformHostLoginAttemptDtoSchema = z.object({
  attemptId: z.string().min(1),
  expiresAt: z.number().int().nonnegative(),
});
export type PlatformHostLoginAttemptDto = z.infer<typeof platformHostLoginAttemptDtoSchema>;

/** Enum values only: never a cookie, a path or a raw error. `reason` is present exactly when `status` is `failed`. */
export const platformHostLoginStatusDtoSchema = z.object({
  status: z.enum(HOST_LOGIN_STATUSES),
  reason: z.enum(HOST_BROWSER_UNAVAILABLE_REASONS).exactOptional(),
});
export type PlatformHostLoginStatusDto = z.infer<typeof platformHostLoginStatusDtoSchema>;

/**
 * `POST /api/platform-accounts/youtube/import-browser` [client]: the browser whose login is
 * read; without one, the user's `platformCookieBrowser`, else `PLATFORM_COOKIE_BROWSER_DEFAULT`.
 */
export const importBrowserRequestSchema = z.object({ browser: z.enum(COOKIE_BROWSERS).exactOptional() }).strict();
export type ImportBrowserRequest = z.infer<typeof importBrowserRequestSchema>;
