import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { credentialsResetDtoSchema, networkAllowlistDtoSchema } from "../../../shared/dto/admin.ts";
import type { RunMode } from "../../../shared/enums.ts";
import { requireAdmin, type AdminService } from "../../application/admin.ts";
import type { RequestPrincipal } from "../../domain/user.ts";
import { principalOf } from "../auth.ts";
import { parseInput, sendValidated } from "../validation.ts";

const allowlistSchema = z.object({ origins: z.array(z.string().max(2048)).max(1000) }).strict();

/**
 * `/api/admin/*`. The outbound allowlist exists only in server mode;
 * `POST /api/admin/credentials/reset` exists in both, because the local user is the
 * administrator. The role is checked before the body is parsed, and the service checks it
 * again on every call.
 */
export function registerAdminRoutes(app: FastifyInstance, deps: { admin: AdminService; mode: RunMode }): void {
  const { admin } = deps;
  const adminOf = (request: FastifyRequest): RequestPrincipal => {
    const principal = principalOf(request);
    requireAdmin(principal);
    return principal;
  };

  app.post("/api/admin/credentials/reset", async (request, reply) =>
    sendValidated(reply, 200, credentialsResetDtoSchema, await admin.resetCredentials(principalOf(request))),
  );

  if (deps.mode !== "server") {
    return;
  }

  app.get("/api/admin/network-allowlist", async (request, reply) =>
    sendValidated(reply, 200, networkAllowlistDtoSchema, admin.getAllowlist(principalOf(request))),
  );

  app.put("/api/admin/network-allowlist", async (request, reply) => {
    const principal = adminOf(request);
    const body = parseInput(allowlistSchema, request.body, "body");
    return sendValidated(reply, 200, networkAllowlistDtoSchema, admin.putAllowlist(principal, body));
  });
}
