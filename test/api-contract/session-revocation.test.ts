import { monotonicFactory } from "ulid";
import { afterEach, describe, expect, it } from "vitest";
import { canonicalJson } from "../../src/server/domain/canonical-json.ts";
import { TaskEventBus } from "../../src/server/pipeline/events.ts";
import { transact } from "../../src/server/pipeline/publish.ts";
import { createTask } from "../../src/server/pipeline/task-state.ts";
import { SSE_HEARTBEAT_MS } from "../../src/shared/defaults.ts";
import { ADMIN_USERNAME, composeServerStack, STACK_PASSWORD, type ComposedStack } from "../fixtures/server/composed-stack.ts";

/**
 * On the whole server composition, revoking sessions (a password change revokes every
 * other session of the account, a logout its own) takes effect on the next request, and an
 * open SSE stream is closed before it would push the account's next event.
 */

const newId = monotonicFactory();
const stacks: ComposedStack[] = [];
afterEach(async () => {
  for (const stack of stacks.splice(0)) await stack.close();
});

/** A queued process_content Task on a local Content of `userId`, created without notifying anyone. */
function queuedTask(stack: ComposedStack, userId: string): string {
  const contentId = newId();
  const now = Date.now();
  return transact(stack.composition.repository, new TaskEventBus(), (scope, outbox) => {
    scope.contents.insert({ id: contentId, userId, source: { kind: "local" }, processingStatus: "queued", createdAt: now, updatedAt: now });
    return createTask(scope, outbox, {
      task: { id: newId(), userId, contentId, kind: "process_content", requestJson: canonicalJson({ requestSchemaVersion: 1, kind: "process_content" }), createdAt: now },
      sourceKind: "local",
      newId,
    }).id;
  });
}

async function readUntilClosed(body: ReadableStream<Uint8Array>, received: string[], timeoutMs: number): Promise<"closed" | "timeout"> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const deadline = setTimeout(() => void reader.cancel(), timeoutMs);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return "closed";
      received.push(decoder.decode(value));
    }
  } catch {
    return "timeout";
  } finally {
    clearTimeout(deadline);
  }
}

/** The single account's id, as `/api/auth/me` names it. */
async function adminId(stack: ComposedStack): Promise<string> {
  return ((await stack.send({ method: "GET", url: "/api/auth/me" }, stack.adminCookie)).json() as { userId: string }).userId;
}

describe("session revocation on the composed server", () => {
  it("a password change rejects the other sessions' cookies and closes their SSE streams before the next event", async () => {
    const stack = await composeServerStack();
    stacks.push(stack);
    const userId = await adminId(stack);
    const other = await stack.login(ADMIN_USERNAME);
    const taskId = queuedTask(stack, userId);
    await stack.composition.app.listen({ host: "127.0.0.1", port: 0 });
    const address = stack.composition.app.server.address();
    if (address === null || typeof address === "string") throw new Error("not listening");

    const stream = await fetch(`http://127.0.0.1:${address.port}/api/tasks/events`, { headers: { cookie: other, accept: "text/event-stream" } });
    expect(stream.status).toBe(200);
    const received: string[] = [];
    // Shorter than a heartbeat: closing must not wait for the heartbeat's database check.
    const ended = readUntilClosed(stream.body as ReadableStream<Uint8Array>, received, SSE_HEARTBEAT_MS - 5000);
    await expect.poll(() => received.join("")).toContain(": connected");

    const changed = await stack.send(
      { method: "POST", url: "/api/auth/change-password", payload: { currentPassword: STACK_PASSWORD, newPassword: "another-placeholder-pw" } },
      stack.adminCookie,
    );
    expect(changed.statusCode).toBe(200);
    expect((await stack.send({ method: "GET", url: "/api/auth/me" }, other)).statusCode).toBe(401);
    // The session that made the change stays.
    expect((await stack.send({ method: "GET", url: "/api/auth/me" }, stack.adminCookie)).statusCode).toBe(200);

    // The scheduler now runs the Task and publishes its events.
    await stack.composition.startBackground();
    expect(await ended).toBe("closed");
    expect(received.join("")).not.toContain("event:");
    const task = stack.composition.repository.withTransaction((scope) => scope.tasks.get(userId, taskId));
    expect(task?.statusProjection).not.toBe("queued");
  });

  it("logging out ends that session only", async () => {
    const stack = await composeServerStack();
    stacks.push(stack);
    const first = await stack.login(ADMIN_USERNAME);
    const second = await stack.login(ADMIN_USERNAME);
    expect((await stack.send({ method: "POST", url: "/api/auth/logout" }, first)).statusCode).toBe(204);
    expect((await stack.send({ method: "GET", url: "/api/auth/me" }, first)).statusCode).toBe(401);
    expect((await stack.send({ method: "GET", url: "/api/auth/me" }, second)).statusCode).toBe(200);
  });
});
