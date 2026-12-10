import { afterEach, describe, expect, it } from "vitest";
import { registerAdminRoutes } from "../../../../src/server/api/routes/admin.ts";
import { credentialsResetDtoSchema, networkAllowlistDtoSchema } from "../../../../src/shared/dto/admin.ts";
import { createAdmin } from "../../../fixtures/pipeline/admin.ts";
import { BOB_TOKEN, createHarness, LOCAL_TOKEN, type Harness } from "../../../fixtures/pipeline/harness.ts";

const admin = { authorization: `Bearer ${LOCAL_TOKEN}` };
const bob = { authorization: `Bearer ${BOB_TOKEN}` };
const open: Harness[] = [];
afterEach(async () => {
  for (const created of open.splice(0)) await created.close();
});

async function setup(mode: "local" | "server" = "server") {
  const h = createHarness();
  open.push(h);
  const stack = createAdmin(h);
  const { app } = await h.app({ mode, extraRoutes: (instance) => registerAdminRoutes(instance, { admin: stack.admin, mode }) });
  return { h, app, ...stack };
}

/** The account and storage administration of a multi-user server, gone with the single account. */
const REMOVED = [
  { method: "GET", url: "/api/admin/users" },
  { method: "POST", url: "/api/admin/users", payload: { username: "carol", password: "placeholder-password", role: "user" } },
  { method: "PATCH", url: "/api/admin/users/local", payload: { status: "suspended" } },
  { method: "POST", url: "/api/admin/users/local/reset-password", payload: { newPassword: "placeholder-password" } },
  { method: "DELETE", url: "/api/admin/users/local" },
  { method: "GET", url: "/api/admin/storage" },
] as const;

describe("/api/admin/* [server]", () => {
  it("replaces the network allowlist", async () => {
    const { app } = await setup();
    const put = await app.inject({ method: "PUT", url: "/api/admin/network-allowlist", headers: admin, payload: { origins: ["HTTPS://Relay.Example:8443"] } });
    expect(networkAllowlistDtoSchema.parse(put.json())).toEqual({ origins: ["https://relay.example:8443"] });
    for (const origins of [["https://*.example"], ["10.0.0.0/8"]]) {
      const rejected = await app.inject({ method: "PUT", url: "/api/admin/network-allowlist", headers: admin, payload: { origins } });
      expect([rejected.statusCode, rejected.json().error.code]).toEqual([400, "invalid_request.allowlist_entry"]);
    }
    const read = await app.inject({ method: "GET", url: "/api/admin/network-allowlist", headers: admin });
    expect(read.json()).toEqual({ origins: ["https://relay.example:8443"] });
  });

  it("answers 403 to a non-admin on every admin endpoint, before validating the body", async () => {
    const { app, h } = await setup();
    const calls = [
      { method: "GET", url: "/api/admin/network-allowlist" },
      { method: "PUT", url: "/api/admin/network-allowlist", payload: { origins: "x" } },
      { method: "POST", url: "/api/admin/credentials/reset" },
    ] as const;
    for (const call of calls) {
      const response = await app.inject({ ...call, headers: bob });
      expect([response.statusCode, response.json().error.class], `${call.method} ${call.url}`).toEqual([403, "forbidden"]);
    }
    expect(h.repository.withTransaction((scope) => scope.users.get("local"))?.status).toBe("active");
  });

  it("has no account or storage administration: those routes answer 404 and change nothing", async () => {
    const { app, h } = await setup();
    for (const call of REMOVED) {
      const response = await app.inject({ ...call, headers: admin });
      expect([response.statusCode, response.json().error.class], `${call.method} ${call.url}`).toEqual([404, "not_found"]);
    }
    expect(h.repository.withTransaction((scope) => scope.users.get("local"))).toMatchObject({ role: "admin", status: "active" });
    expect(h.repository.withTransaction((scope) => scope.users.list()).map((user) => user.id).sort()).toEqual(["bob", "local"].sort());
  });
});

describe("POST /api/admin/credentials/reset", () => {
  it("exists in both modes; the allowlist only in server mode", async () => {
    for (const mode of ["local", "server"] as const) {
      const { app } = await setup(mode);
      const reset = await app.inject({ method: "POST", url: "/api/admin/credentials/reset", headers: admin });
      expect(reset.statusCode, mode).toBe(200);
      expect(credentialsResetDtoSchema.parse(reset.json()).credentialsResetAt).toBeGreaterThan(0);
      const allowlist = await app.inject({ method: "GET", url: "/api/admin/network-allowlist", headers: admin });
      expect(allowlist.statusCode, mode).toBe(mode === "server" ? 200 : 404);
    }
  });
});
