import { afterEach, describe, expect, it } from "vitest";
import { monotonicFactory } from "ulid";
import { canonicalJson } from "../../../../src/server/domain/canonical-json.ts";
import { TaskEventBus } from "../../../../src/server/pipeline/events.ts";
import { transact } from "../../../../src/server/pipeline/publish.ts";
import { createTask } from "../../../../src/server/pipeline/task-state.ts";
import { maintenanceDtoSchema, systemActivityDtoSchema } from "../../../../src/shared/dto/backup.ts";
import { HttpUpdateFeed } from "../../../../src/server/adapters/update-feed/index.ts";
import { registerUpdateCheckRoute } from "../../../../src/server/api/routes/system.ts";
import { UpdateCheckService } from "../../../../src/server/application/update-check.ts";
import { OutboundHttpError } from "../../../../src/server/ports/outbound-http.ts";
import { authMeDtoSchema, updateCheckDtoSchema, versionDtoSchema } from "../../../../src/shared/dto/system.ts";
import { ScriptedHttp, type HttpHandler } from "../../../fixtures/platform/scripted-io.ts";
import { composeLocalStack, type ComposedLocalStack } from "../../../fixtures/server/composed-local-stack.ts";
import { composeServerStack } from "../../../fixtures/server/composed-stack.ts";
import { BOB_TOKEN, createHarness, LOCAL_TOKEN, type Harness } from "../../../fixtures/pipeline/harness.ts";

const open: Harness[] = [];
afterEach(async () => {
  for (const created of open.splice(0)) await created.close();
});

describe("system routes", () => {
  it("report the version with the run mode, and who the caller is", async () => {
    const h = createHarness();
    open.push(h);
    const { app } = await h.app();
    const version = await app.inject({ method: "GET", url: "/api/version", headers: { authorization: `Bearer ${LOCAL_TOKEN}` } });
    expect(versionDtoSchema.parse(version.json())).toEqual({ version: "0.0.0-test", mode: "local" });

    const me = await app.inject({ method: "GET", url: "/api/auth/me", headers: { authorization: `Bearer ${LOCAL_TOKEN}` } });
    expect(authMeDtoSchema.parse(me.json())).toEqual({ userId: "local", role: "admin", mode: "local", mustChangePassword: false });
    const bob = await app.inject({ method: "GET", url: "/api/auth/me", headers: { authorization: `Bearer ${BOB_TOKEN}` } });
    expect(bob.json()).toEqual({ userId: "bob", role: "user", mode: "local", mustChangePassword: false });
    expect((await app.inject({ method: "GET", url: "/api/auth/me" })).statusCode).toBe(401);
  });

  it("no longer serve the start-up self-check route", async () => {
    const h = createHarness();
    open.push(h);
    const { app } = await h.app();
    const response = await app.inject({ method: "GET", url: "/api/spike/m0", headers: { authorization: `Bearer ${LOCAL_TOKEN}` } });
    expect(response.statusCode).toBe(404);
  });
});

describe("maintenance before an update install (local composition)", () => {
  const stacks: ComposedLocalStack[] = [];
  afterEach(async () => {
    for (const stack of stacks.splice(0)) await stack.close();
  });

  async function stack(): Promise<ComposedLocalStack> {
    const created = await composeLocalStack();
    stacks.push(created);
    await created.composition.startBackground();
    return created;
  }

  function addUnfinishedTask(created: ComposedLocalStack): string {
    const repository = created.composition.repository;
    const newId = monotonicFactory();
    const contentId = newId();
    repository.withTransaction((scope) =>
      scope.contents.insert({ id: contentId, userId: "local", source: { kind: "local" }, processingStatus: "queued", createdAt: 1, updatedAt: 1 }),
    );
    return transact(repository, new TaskEventBus(), (scope, outbox) =>
      createTask(scope, outbox, {
        task: { id: newId(), userId: "local", contentId, kind: "process_content", requestJson: canonicalJson({ requestSchemaVersion: 1, kind: "process_content" }), createdAt: 1 },
        sourceKind: "local",
        newId,
      }).id,
    );
  }

  it("refuses to enter with an unfinished Task, leaving changes allowed", async () => {
    const s = await stack();
    const taskId = addUnfinishedTask(s);
    const activity = await s.send({ method: "GET", url: "/api/system/activity" });
    expect(systemActivityDtoSchema.parse(activity.json())).toEqual({ unfinishedTasks: 1, chatInflight: false, backupExport: false });
    const refused = await s.send({ method: "POST", url: "/api/system/maintenance", payload: { reason: "update_install" } });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.code).toBe("conflict.tasks_unfinished");
    expect((await s.send({ method: "PATCH", url: "/api/settings", payload: { theme: "dark" } })).statusCode).toBe(200);
    expect((await s.send({ method: "POST", url: `/api/tasks/${taskId}/cancel` })).statusCode).toBeLessThan(300);
  });

  it("while armed refuses every change with conflict.maintenance, answers reads, and ends on DELETE", async () => {
    const s = await stack();
    const armed = await s.send({ method: "POST", url: "/api/system/maintenance", payload: { reason: "update_install" } });
    expect(armed.statusCode).toBe(200);
    expect(maintenanceDtoSchema.parse(armed.json()).until).toBeGreaterThan(Date.now());

    for (const request of [
      { method: "POST", url: "/api/contents/import", payload: { items: [{ url: "https://www.youtube.com/watch?v=placeholder0" }] } },
      { method: "POST", url: "/api/contents/local-file", payload: {} },
      { method: "POST", url: "/api/tasks/01TASK/retry-stage", payload: { stage: "asr" } },
      { method: "POST", url: "/api/contents/01CONTENT/chat/messages", payload: { text: "hi" } },
      { method: "POST", url: "/api/backup/exports", payload: {} },
      { method: "PATCH", url: "/api/settings", payload: { theme: "dark" } },
      { method: "POST", url: "/api/system/maintenance", payload: { reason: "update_install" } },
    ] as const) {
      const response = await s.send(request);
      expect(response.statusCode, request.url).toBe(409);
      expect(response.json().error.code, request.url).toBe("conflict.maintenance");
    }
    expect((await s.send({ method: "GET", url: "/api/settings" })).statusCode).toBe(200);
    expect((await s.send({ method: "GET", url: "/api/contents" })).statusCode).toBe(200);
    expect((await s.send({ method: "GET", url: "/api/system/activity" })).statusCode).toBe(200);

    expect((await s.send({ method: "DELETE", url: "/api/system/maintenance" })).statusCode).toBe(204);
    expect((await s.send({ method: "PATCH", url: "/api/settings", payload: { theme: "dark" } })).statusCode).toBe(200);
  });

  it("rejects a body without the update-install reason", async () => {
    const s = await stack();
    const response = await s.send({ method: "POST", url: "/api/system/maintenance", payload: { reason: "other" } });
    expect(response.statusCode).toBe(400);
    expect((await s.send({ method: "PATCH", url: "/api/settings", payload: { theme: "dark" } })).statusCode).toBe(200);
  });

  it("does not exist in server mode", async () => {
    const created = await composeServerStack();
    try {
      for (const request of [
        { method: "GET", url: "/api/system/activity" },
        { method: "POST", url: "/api/system/maintenance", payload: { reason: "update_install" } },
        { method: "DELETE", url: "/api/system/maintenance" },
      ] as const) {
        expect((await created.send(request, created.adminCookie)).statusCode, request.url).toBe(404);
      }
    } finally {
      await created.close();
    }
  });
});

describe("GET /api/system/update-check [server]", () => {
  const MANIFEST = {
    version: "0.9.3",
    notes: "新增\n- <b>服务端</b>备份",
    pub_date: "2026-12-10T08:00:00Z",
    platforms: { "windows-x86_64": { signature: "placeholder-signature", url: "https://github.com/example/releases/download/v0.9.3/setup.exe" } },
  };

  /** A server app whose update feed answers from `handler`; nothing leaves the machine. */
  async function setup(handler: HttpHandler, version = "0.9.2") {
    const h = createHarness();
    open.push(h);
    const http = new ScriptedHttp(handler);
    const updateCheck = new UpdateCheckService({ feed: new HttpUpdateFeed({ http, timeoutMs: 50 }), version });
    const { app } = await h.app({ mode: "server", extraRoutes: (instance) => registerUpdateCheckRoute(instance, { updateCheck }) });
    const check = (token = LOCAL_TOKEN) => app.inject({ method: "GET", url: "/api/system/update-check", headers: { authorization: `Bearer ${token}` } });
    return { http, check };
  }

  it("answers the newer release with version, date and notes only", async () => {
    const { check } = await setup(() => ({ body: MANIFEST }));
    const response = await check();
    expect(response.statusCode).toBe(200);
    expect(updateCheckDtoSchema.parse(response.json())).toEqual({
      currentVersion: "0.9.2",
      latest: { version: "0.9.3", pubDate: Date.parse("2026-12-10T08:00:00Z"), notes: "新增\n- <b>服务端</b>备份" },
    });
    expect(response.body).not.toMatch(/signature|setup\.exe|https?:/u);
  });

  it("answers without a release when already up to date", async () => {
    const { check } = await setup(() => ({ body: MANIFEST }), "0.9.3");
    const response = await check();
    expect([response.statusCode, response.json()]).toEqual([200, { currentVersion: "0.9.3" }]);
  });

  it.each([
    ["a malformed manifest", () => ({ body: { version: "latest" } })],
    ["an error status", () => ({ status: 503, body: "unavailable" })],
    ["a network failure", () => new OutboundHttpError("before_send", "network")],
  ] as const)("answers source_unreachable to %s", async (_name, handler) => {
    const { check } = await setup(handler);
    const response = await check();
    expect([response.statusCode, response.json().error.class]).toEqual([422, "source_unreachable"]);
  });

  it("answers source_unreachable when the feed does not answer in time", async () => {
    const { check } = await setup(
      (request) =>
        new Promise((resolve) => {
          request.signal.addEventListener("abort", () => resolve(new OutboundHttpError("before_send", "aborted")), { once: true });
        }),
    );
    expect((await check()).json().error.class).toBe("source_unreachable");
  });

  it("refuses a non-administrator with 403 before reading the feed", async () => {
    const { check, http } = await setup(() => ({ body: MANIFEST }));
    const response = await check(BOB_TOKEN);
    expect([response.statusCode, response.json().error.class]).toEqual([403, "forbidden"]);
    expect(http.requests).toEqual([]);
  });
});
