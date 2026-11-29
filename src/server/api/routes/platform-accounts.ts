import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  platformAccountDtoSchema,
  platformAccountListDtoSchema,
  platformCheckDtoSchema,
  platformHostLoginAttemptDtoSchema,
  platformHostLoginStatusDtoSchema,
  platformQrAttemptDtoSchema,
  platformQrStatusDtoSchema,
  importBrowserRequestSchema,
  type PlatformLoginMethodsDto,
} from "../../../shared/dto/platform-account.ts";
import type { Platform, RunMode } from "../../../shared/enums.ts";
import { LOGIN_PLATFORMS } from "../../../shared/platforms.ts";
import { requireAdmin } from "../../application/admin.ts";
import type { PlatformAccountService } from "../../application/platform-accounts.ts";
import type { PlatformHostLoginService } from "../../application/platform-host-login.ts";
import type { PlatformQrLoginService } from "../../application/platform-qr-login.ts";
import { amberError } from "../../domain/errors.ts";
import { principalOf } from "../auth.ts";
import { isSameMachineRequest } from "../client-ip.ts";
import { parseInput, sendValidated } from "../validation.ts";
import { requestSignal, TEXT_BODY_LIMIT_BYTES } from "./contents.ts";

const platformParamsSchema = z.object({ platform: z.string().min(1) });
const qrAttemptParamsSchema = z.object({ attemptId: z.string().min(1) });
const hostLoginParamsSchema = z.object({ platform: z.string().min(1), attemptId: z.string().min(1) });
/** Secret-bearing request body: defined here on the server only, never in `src/shared` (the shared-secrets guard). */
const putCookiesRequestSchema = z.object({ value: z.string().min(1), confirm: z.literal(true).optional() }).strict();
/** The platforms whose login can be read out of a browser profile, each with its own route. */
const BROWSER_COOKIE_PLATFORMS: readonly Platform[] = ["youtube"];

function platformOf(params: unknown): Platform {
  const { platform } = parseInput(platformParamsSchema, params, "params");
  // A platform without login support has no account routes: the same 404 as an unknown one.
  if (!(LOGIN_PLATFORMS as readonly string[]).includes(platform)) {
    throw amberError("not_found", "no such platform");
  }
  return platform as Platform;
}

function isSameMachine(request: FastifyRequest): boolean {
  return isSameMachineRequest({ peer: request.socket.remoteAddress, headers: request.headers });
}

/** The host's browser serves only someone sitting at the host: checked before anything else of the request. */
function requireSameMachine(request: FastifyRequest): void {
  if (!isSameMachine(request)) {
    throw amberError("forbidden", "this login method is only available on the machine running Amber", { code: "forbidden.remote_client" });
  }
}

export interface PlatformAccountRouteDeps {
  platformAccounts: PlatformAccountService;
  mode: RunMode;
  /** Server mode: QR code login. */
  qrLogin?: PlatformQrLoginService;
  /**
   * Server mode, present exactly when the host-browser switch is in effect: the official
   * login page in the host's browser, and reading the host's browser profile for
   * administrators; both for same-machine requests only.
   */
  hostLogin?: PlatformHostLoginService;
}

/**
 * `/api/platform-accounts*`; an unsupported platform, or one without login support, is a 404
 * like any unknown path. The QR login routes exist in server mode only; the desktop client logs in
 * through its own window instead. The host-browser routes exist only while the host-browser
 * switch is in effect. The account list names the login methods the request at hand may use.
 */
export function registerPlatformAccountRoutes(app: FastifyInstance, deps: PlatformAccountRouteDeps): void {
  const { platformAccounts, qrLogin } = deps;
  const hostLogin = deps.mode === "server" ? deps.hostLogin : undefined;

  if (deps.mode === "server" && qrLogin !== undefined) {
    app.post("/api/platform-accounts/bilibili/qr", async (request, reply) =>
      sendValidated(
        reply,
        200,
        platformQrAttemptDtoSchema,
        await qrLogin.start(principalOf(request), "bilibili", requestSignal(reply), request.sessionGuard),
      ),
    );

    app.get("/api/platform-accounts/bilibili/qr/:attemptId", async (request, reply) => {
      const { attemptId } = parseInput(qrAttemptParamsSchema, request.params, "params");
      return sendValidated(reply, 200, platformQrStatusDtoSchema, await qrLogin.status(principalOf(request), "bilibili", attemptId, requestSignal(reply)));
    });
  }

  if (hostLogin !== undefined) {
    app.post("/api/platform-accounts/:platform/host-login", async (request, reply) => {
      requireSameMachine(request);
      const platform = platformOf(request.params);
      return sendValidated(reply, 200, platformHostLoginAttemptDtoSchema, await hostLogin.start(principalOf(request), request.sessionGuard, platform));
    });

    app.get("/api/platform-accounts/:platform/host-login/:attemptId", async (request, reply) => {
      requireSameMachine(request);
      const platform = platformOf(request.params);
      const { attemptId } = parseInput(hostLoginParamsSchema, request.params, "params");
      return sendValidated(reply, 200, platformHostLoginStatusDtoSchema, hostLogin.status(principalOf(request), platform, attemptId));
    });

    app.delete("/api/platform-accounts/:platform/host-login/:attemptId", async (request, reply) => {
      requireSameMachine(request);
      const platform = platformOf(request.params);
      const { attemptId } = parseInput(hostLoginParamsSchema, request.params, "params");
      await hostLogin.cancel(principalOf(request), platform, attemptId);
      return reply.code(204).send();
    });
  }

  // The desktop client reads the login from a browser profile of its user. In server mode the
  // profile is the one of the system user running Amber, so only an administrator at that
  // machine may read it, and only while the host-browser switch is in effect.
  if (deps.mode === "local" || hostLogin !== undefined) {
    for (const platform of BROWSER_COOKIE_PLATFORMS) {
      app.post(`/api/platform-accounts/${platform}/import-browser`, async (request, reply) => {
        const principal = principalOf(request);
        if (deps.mode === "server") {
          requireSameMachine(request);
          requireAdmin(principal);
        }
        const { browser } = parseInput(importBrowserRequestSchema, request.body ?? {}, "body");
        return sendValidated(reply, 200, platformAccountDtoSchema, await platformAccounts.importFromBrowser(principal, platform, browser, requestSignal(reply), request.sessionGuard));
      });
    }
  }

  const methodsOf = (request: FastifyRequest): PlatformLoginMethodsDto => {
    const nearby = hostLogin !== undefined && isSameMachine(request);
    const readsBrowser = deps.mode === "local" || (nearby && principalOf(request).role === "admin");
    return {
      hostLogin: nearby ? hostLogin.platforms : [],
      browserCookies: readsBrowser ? [...BROWSER_COOKIE_PLATFORMS] : [],
      qrLogin: deps.mode === "server" && qrLogin !== undefined ? qrLogin.platforms : [],
    };
  };

  app.get("/api/platform-accounts", async (request, reply) => {
    return sendValidated(reply, 200, platformAccountListDtoSchema, platformAccounts.list(principalOf(request), methodsOf(request)));
  });

  app.put("/api/platform-accounts/:platform/cookies", { bodyLimit: TEXT_BODY_LIMIT_BYTES }, async (request, reply) => {
    const platform = platformOf(request.params);
    const { value, confirm } = parseInput(putCookiesRequestSchema, request.body, "body");
    const principal = principalOf(request);
    const stored =
      confirm === true
        ? await platformAccounts.confirmCookies(principal, platform, value, requestSignal(reply), request.sessionGuard)
        : platformAccounts.putCookies(principal, platform, value);
    return sendValidated(reply, 200, platformAccountDtoSchema, stored);
  });

  app.post("/api/platform-accounts/:platform/check", async (request, reply) => {
    const platform = platformOf(request.params);
    return sendValidated(reply, 200, platformCheckDtoSchema, await platformAccounts.check(principalOf(request), platform, requestSignal(reply)));
  });

  app.delete("/api/platform-accounts/:platform", async (request, reply) => {
    const platform = platformOf(request.params);
    platformAccounts.delete(principalOf(request), platform);
    return reply.code(204).send();
  });
}
