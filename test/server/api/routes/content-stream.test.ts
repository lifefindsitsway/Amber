import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { httpLoggerOptions } from "../../../../src/server/adapters/logger/index.ts";
import { ContentStreamService } from "../../../../src/server/application/content-stream.ts";
import { installAuthentication } from "../../../../src/server/api/auth.ts";
import { installErrorHandling } from "../../../../src/server/api/errors.ts";
import { registerContentStreamRoutes, streamTicketPrincipal } from "../../../../src/server/api/routes/content-stream.ts";
import { AmberError, appError } from "../../../../src/server/domain/errors.ts";
import type { PlatformAccess } from "../../../../src/server/pipeline/stages/platform-access.ts";
import type { AuthAdapter } from "../../../../src/server/ports/auth-adapter.ts";
import { relayedMediaLapse, type MediaRelay, type RelayedBody, type RelayedMedia, type RelayedMediaHandle, type RelayedRange } from "../../../../src/server/ports/media-relay.ts";
import type { PlatformSourceAdapter } from "../../../../src/server/ports/platform-source.ts";
import { SSE_HEARTBEAT_MS } from "../../../../src/shared/defaults.ts";
import { streamSessionResponseSchema } from "../../../../src/shared/dto/media.ts";
import { createHarness, LOCAL, LOCAL_TOKEN, silentLogger, type Harness } from "../../../fixtures/pipeline/harness.ts";

const harnesses: Harness[] = [];
const apps: FastifyInstance[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const app of apps.splice(0)) await app.close();
  for (const h of harnesses.splice(0)) await h.close();
});

const BODY = Buffer.from(Array.from({ length: 1000 }, (_, index) => (index * 13 + 5) % 251));
const ORIGIN = "https://amber.example.test";

/** A relay over `BODY`; `hold` keeps bodies open until released, `cut` ends them short with an error. */
class TestRelay implements MediaRelay {
  opens: Array<RelayedRange | undefined> = [];
  signals: AbortSignal[] = [];
  openError: Error | undefined;
  hold: Promise<void> | undefined;
  /** Delays opening the upstream, as a slow CDN answering the request's headers would. */
  openGate: Promise<void> | undefined;
  cut = false;

  async resolveRelayedStream(): Promise<RelayedMedia> {
    return { handle: Object.freeze({}) as RelayedMediaHandle, totalBytes: BODY.length, height: 720, mimeType: "video/mp4" };
  }

  async openRelayedStream(_handle: RelayedMediaHandle, range: RelayedRange | undefined, signal: AbortSignal): Promise<RelayedBody> {
    if (this.openError !== undefined) {
      throw this.openError;
    }
    this.opens.push(range);
    if (this.openGate !== undefined) {
      await this.openGate;
    }
    this.signals.push(signal);
    const { start, end } = range ?? { start: 0, end: BODY.length - 1 };
    const hold = this.hold;
    const cut = this.cut;
    const body = (async function* () {
      yield BODY.subarray(start, start + 1);
      if (hold !== undefined) {
        await Promise.race([hold, new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))]);
      }
      if (cut) {
        throw new AmberError(appError("source_unreachable"), "media ended early (host cdn.test)");
      }
      yield BODY.subarray(start + 1, end + 1);
    })();
    return { body, close: () => undefined };
  }
}

interface Built {
  app: FastifyInstance;
  relay: TestRelay;
  contentId: string;
  service: ContentStreamService;
  logLines: string[];
  /** Server mode: whether the fake login session is still good. */
  session: { valid: boolean };
}

async function build(mode: "local" | "server", options: { playConnectionsMax?: number } = {}): Promise<Built> {
  const h = createHarness();
  harnesses.push(h);
  const relay = new TestRelay();
  const platforms: PlatformAccess = {
    adapterFor: (kind) =>
      ({ kind, resolveRelayedStream: relay.resolveRelayedStream.bind(relay), openRelayedStream: relay.openRelayedStream.bind(relay) }) as unknown as PlatformSourceAdapter,
    credentialFor: () => undefined,
    markExpired: () => undefined,
  };
  const service = new ContentStreamService({
    repository: h.repository,
    platforms,
    tickets: mode === "local",
    ...(options.playConnectionsMax === undefined ? {} : { limits: { playConnectionsMax: options.playConnectionsMax } }),
  });
  const contentId = h.newId();
  h.repository.withTransaction((scope) =>
    scope.contents.insert({ id: contentId, userId: LOCAL.userId, source: { kind: "douyin", platformContentId: "7900000000000000001" }, title: "v", processingStatus: "succeeded", createdAt: 1, updatedAt: 1 }),
  );
  const session = { valid: true };
  const auth: AuthAdapter =
    mode === "local"
      ? { authenticate: ({ headers }) => (headers["authorization"] === `Bearer ${LOCAL_TOKEN}` ? LOCAL : null) }
      : {
          authenticate: () => null,
          authenticateWithSession: ({ headers }) => {
            const id = headers["x-test-session"];
            return typeof id === "string" ? { principal: { ...LOCAL, mode: "server" }, session: { sessionIdHash: id } } : null;
          },
          isRevoked: () => false,
          isSessionValid: () => session.valid,
        };
  const logLines: string[] = [];
  const app = Fastify({ logger: httpLoggerOptions({ level: "info", destination: { write: (line) => void logLines.push(line) } }) });
  apps.push(app);
  installAuthentication(app, auth, mode === "local" ? { mode, ticketPrincipal: streamTicketPrincipal(service) } : { mode, publicOrigin: ORIGIN });
  installErrorHandling(app, silentLogger);
  registerContentStreamRoutes(app, { contentStream: service });
  // Another route of the same Content, to show a ticket opens nothing else.
  app.get("/api/contents/:id/other", async () => ({ ok: true }));
  await app.ready();
  return { app, relay, contentId, service, logLines, session };
}

const LOCAL_AUTH = { authorization: `Bearer ${LOCAL_TOKEN}` };
const serverHeaders = (session = "login-1") => ({ "x-test-session": session, "x-amber-request": "1", origin: ORIGIN });

async function openSession(built: Built, headers: Record<string, string> = LOCAL_AUTH) {
  const response = await built.app.inject({ method: "POST", url: `/api/contents/${built.contentId}/stream-session`, headers });
  expect(response.statusCode).toBe(200);
  return streamSessionResponseSchema.parse(response.json());
}

describe("POST /api/contents/:id/stream-session and GET | HEAD /api/contents/:id/stream (local)", () => {
  it("serves the whole file with 200, a single or tail range with 206 and past the end 416, by ticket alone", async () => {
    const built = await build("local");
    const { url, totalBytes } = await openSession(built);
    expect(totalBytes).toBe(BODY.length);
    const whole = await built.app.inject({ method: "GET", url });
    expect(whole.statusCode).toBe(200);
    expect(whole.headers["content-length"]).toBe(String(BODY.length));
    expect(whole.headers["content-type"]).toBe("video/mp4");
    expect(whole.headers["accept-ranges"]).toBe("bytes");
    expect(whole.rawPayload).toEqual(BODY);
    const part = await built.app.inject({ method: "GET", url, headers: { range: "bytes=10-19" } });
    expect(part.statusCode).toBe(206);
    expect(part.headers["content-range"]).toBe(`bytes 10-19/${BODY.length}`);
    expect(part.rawPayload).toEqual(BODY.subarray(10, 20));
    const tail = await built.app.inject({ method: "GET", url, headers: { range: "bytes=-10" } });
    expect(tail.statusCode).toBe(206);
    expect(tail.rawPayload).toEqual(BODY.subarray(990));
    expect(built.relay.opens).toEqual([undefined, { start: 10, end: 19 }, { start: 990, end: 999 }]);
    const beyond = await built.app.inject({ method: "GET", url, headers: { range: `bytes=${BODY.length}-` } });
    expect(beyond.statusCode).toBe(416);
    expect(beyond.headers["content-range"]).toBe(`bytes */${BODY.length}`);
    expect(beyond.json().error.code).toBe("invalid_request.range_not_satisfiable");
    expect(built.relay.opens).toHaveLength(3);
  });

  it("answers HEAD from the pinned length without asking the platform", async () => {
    const built = await build("local");
    const { url } = await openSession(built);
    const head = await built.app.inject({ method: "HEAD", url, headers: { range: "bytes=100-199" } });
    expect(head.statusCode).toBe(206);
    expect(head.headers["content-length"]).toBe("100");
    expect(head.headers["content-range"]).toBe(`bytes 100-199/${BODY.length}`);
    expect(head.rawPayload).toHaveLength(0);
    expect((await built.app.inject({ method: "HEAD", url })).statusCode).toBe(200);
    expect(built.relay.opens).toHaveLength(0);
  });

  it("admits the ticket only on this route's GET and HEAD, and only while its session lives", async () => {
    const built = await build("local");
    const { url, playId } = await openSession(built);
    const query = new URL(url, "http://x").search;
    expect((await built.app.inject({ method: "GET", url: `/api/contents/${built.contentId}/other${query}` })).statusCode).toBe(401);
    expect((await built.app.inject({ method: "POST", url: `/api/contents/${built.contentId}/stream-session${query}` })).statusCode).toBe(401);
    expect((await built.app.inject({ method: "GET", url: `/api/contents/${built.contentId}/stream?play=${playId}&ticket=AAAA` })).statusCode).toBe(401);
    expect((await built.app.inject({ method: "GET", url: `/api/contents/${built.contentId}/stream?play=${playId}` })).statusCode).toBe(401);
    // The sidecar token works without a ticket.
    expect((await built.app.inject({ method: "HEAD", url: `/api/contents/${built.contentId}/stream?play=${playId}`, headers: LOCAL_AUTH })).statusCode).toBe(200);
    // A lapsed file ends the session; its ticket opens nothing any more.
    built.relay.openError = new AmberError(appError("invalid_request", { code: "invalid_request.link_expired" }), "media answered HTTP 403 (host cdn.test)", { cause: relayedMediaLapse() });
    const lapsed = await built.app.inject({ method: "GET", url });
    expect(lapsed.statusCode).toBe(400);
    expect(lapsed.json().error.code).toBe("invalid_request.link_expired");
    expect((await built.app.inject({ method: "HEAD", url })).statusCode).toBe(401);
    expect((await built.app.inject({ method: "HEAD", url: `/api/contents/${built.contentId}/stream?play=${playId}`, headers: LOCAL_AUTH })).statusCode).toBe(404);
  });

  it("refuses a connection past the limit with 429 and Retry-After, the open one going on", async () => {
    const built = await build("local", { playConnectionsMax: 1 });
    const { url } = await openSession(built);
    let release = (): void => undefined;
    built.relay.hold = new Promise<void>((resolve) => (release = resolve));
    const first = built.app.inject({ method: "GET", url });
    await vi.waitFor(() => expect(built.relay.opens).toHaveLength(1));
    const refused = await built.app.inject({ method: "GET", url, headers: { range: "bytes=0-9" } });
    expect(refused.statusCode).toBe(429);
    expect(refused.headers["retry-after"]).toMatch(/^\d+$/);
    expect(refused.json().error).toMatchObject({ code: "rate_limited.stream_busy", details: { retryAfterMs: expect.any(Number) } });
    release();
    const done = await first;
    expect(done.statusCode).toBe(200);
    expect(done.rawPayload).toEqual(BODY);
  });

  it("frees the connection slot of a client that left while the upstream was still opening", async () => {
    const built = await build("local", { playConnectionsMax: 1 });
    const { url } = await openSession(built);
    let openUpstream = (): void => undefined;
    built.relay.openGate = new Promise<void>((resolve) => (openUpstream = resolve));
    await built.app.listen({ host: "127.0.0.1", port: 0 });
    const address = built.app.server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const gone = new AbortController();
    const left = fetch(`http://127.0.0.1:${port}${url}`, { signal: gone.signal }).catch(() => undefined);
    await vi.waitFor(() => expect(built.relay.opens).toHaveLength(1));
    gone.abort();
    await left;
    await new Promise((resolve) => setTimeout(resolve, 50));
    built.relay.openGate = undefined;
    openUpstream();
    await vi.waitFor(async () => {
      const next = await built.app.inject({ method: "GET", url, headers: { range: "bytes=0-9" } });
      expect(next.statusCode).toBe(206);
    });
  });

  it("drops the connection when the platform breaks off, never completing the response", async () => {
    const built = await build("local");
    const { url } = await openSession(built);
    built.relay.cut = true;
    const response = await built.app.inject({ method: "GET", url }).catch((error: unknown) => error);
    if (!(response instanceof Error)) {
      expect((response as { rawPayload: Buffer }).rawPayload.length).toBeLessThan(BODY.length);
    }
  });

  it("logs the stream route without its query", async () => {
    const built = await build("local");
    const { url } = await openSession(built);
    await built.app.inject({ method: "GET", url, headers: { range: "bytes=0-9" } });
    const lines = built.logLines.filter((line) => line.includes("/stream"));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of built.logLines) {
      expect(line).not.toMatch(/ticket=|play=/);
    }
  });
});

describe("stream routes (server)", () => {
  it("binds the play session to the login session that opened it; the URL carries no secret", async () => {
    const built = await build("server");
    const { url } = await openSession(built, serverHeaders());
    expect(new URL(url, "http://x").searchParams.has("ticket")).toBe(false);
    expect((await built.app.inject({ method: "GET", url, headers: { "x-test-session": "login-1", range: "bytes=0-9" } })).statusCode).toBe(206);
    expect((await built.app.inject({ method: "GET", url, headers: { "x-test-session": "login-2" } })).statusCode).toBe(404);
    expect((await built.app.inject({ method: "GET", url })).statusCode).toBe(401);
  });

  it("stops a transfer once its login session is no longer valid", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const built = await build("server");
    const { url } = await openSession(built, serverHeaders());
    built.relay.hold = new Promise<void>(() => undefined);
    const transfer = built.app.inject({ method: "GET", url, headers: { "x-test-session": "login-1" } }).catch((error: unknown) => error);
    await vi.waitFor(() => expect(built.relay.opens).toHaveLength(1));
    built.session.valid = false;
    vi.advanceTimersByTime(SSE_HEARTBEAT_MS);
    await vi.waitFor(() => expect(built.relay.signals[0]?.aborted).toBe(true));
    const settled = await transfer;
    if (!(settled instanceof Error)) {
      expect((settled as { rawPayload: Buffer }).rawPayload.length).toBeLessThan(BODY.length);
    }
  });
});
