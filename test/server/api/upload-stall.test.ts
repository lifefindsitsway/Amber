import { existsSync, readdirSync } from "node:fs";
import { connect, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { abortStalledUpload, UploadStalledError } from "../../../src/server/api/upload-stall.ts";
import { FIGURE_SCRATCH_DIR } from "../../../src/server/application/figure-images.ts";
import { composeServerStack, STACK_ORIGIN, type ComposedStack } from "../../fixtures/server/composed-stack.ts";

/** The routes under test give up on a silent client after this, not after a minute (repeated in the hoisted mock). */
const STALL_MS = 300;
vi.mock("../../../src/shared/defaults.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/shared/defaults.ts")>()),
  UPLOAD_STALL_TIMEOUT_MS: 300,
}));

const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function listening(app: FastifyInstance): Promise<number> {
  await app.listen({ host: "127.0.0.1", port: 0 });
  return (app.server.address() as AddressInfo).port;
}

/** A raw HTTP/1.1 client: writes the head, then whatever body the test hands it, and collects the answer. */
function rawRequest(port: number, head: string): { socket: Socket; closed: Promise<string> } {
  const socket = connect(port, "127.0.0.1");
  const received: Buffer[] = [];
  socket.on("data", (chunk: Buffer) => received.push(chunk));
  const closed = new Promise<string>((resolve) => {
    socket.on("close", () => resolve(Buffer.concat(received).toString("latin1")));
    socket.on("error", () => undefined);
  });
  socket.write(head);
  return { socket, closed };
}

async function streamingApp(timeoutMs: number, options: { consumeAfterMs?: number } = {}) {
  const app = Fastify();
  closers.push(() => app.close());
  const seen: { error?: unknown; bytes: number } = { bytes: 0 };
  app.addContentTypeParser("application/octet-stream", (_request, payload, done) => done(null, payload));
  app.post("/upload", async (request) => {
    abortStalledUpload(request, timeoutMs);
    if (options.consumeAfterMs !== undefined) await sleep(options.consumeAfterMs);
    try {
      for await (const chunk of request.body as AsyncIterable<Buffer>) seen.bytes += chunk.length;
    } catch (error) {
      seen.error = error;
      throw error;
    }
    return { bytes: seen.bytes };
  });
  return { port: await listening(app), seen };
}

const octetHead = (length: number) => `POST /upload HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/octet-stream\r\nContent-Length: ${length}\r\nConnection: close\r\n\r\n`;

describe("abortStalledUpload", () => {
  it("destroys a request whose client stops sending, failing the body stream with UploadStalledError", async () => {
    const { port, seen } = await streamingApp(200);
    const { socket, closed } = rawRequest(port, octetHead(1024 * 1024));
    socket.write(Buffer.alloc(4096, 1));
    const started = Date.now();
    await closed;
    // Never before the timeout: a quarter-timeout check granularity only makes it later.
    expect(Date.now() - started).toBeGreaterThanOrEqual(150);
    await vi.waitFor(() => expect(seen.error).toBeInstanceOf(UploadStalledError));
    expect(seen.bytes).toBe(4096);
  });

  it("lets a slow client that keeps sending finish", async () => {
    const { port } = await streamingApp(200);
    const chunks = 12;
    const { socket, closed } = rawRequest(port, octetHead(chunks * 100));
    for (let index = 0; index < chunks; index += 1) {
      socket.write(Buffer.alloc(100, 2));
      await sleep(60);
    }
    const answer = await closed;
    expect(answer).toMatch(/^HTTP\/1\.1 200/u);
    expect(answer).toContain(`{"bytes":${chunks * 100}}`);
  });

  it("does not count time the server itself is behind with bytes already received", async () => {
    const size = 8 * 1024 * 1024;
    const { port } = await streamingApp(200, { consumeAfterMs: 700 });
    const { socket, closed } = rawRequest(port, octetHead(size));
    socket.write(Buffer.alloc(size, 3));
    const answer = await closed;
    expect(answer).toMatch(/^HTTP\/1\.1 200/u);
    expect(answer).toContain(`{"bytes":${size}}`);
  });
});

/** Every `.partial` file under `dir`: what an interrupted atomic write would leave. */
function partials(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".partial"));
}

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name);
}

describe("the streamed upload routes with a silent client", () => {
  async function stackOnPort(): Promise<{ stack: ComposedStack; port: number; userId: string }> {
    const stack = await composeServerStack();
    closers.push(() => stack.close());
    await stack.composition.startBackground();
    const port = await listening(stack.composition.app);
    const me = await stack.send({ method: "GET", url: "/api/auth/me" }, stack.adminCookie);
    return { stack, port, userId: (me.json() as { userId: string }).userId };
  }

  const headOf = (path: string, contentType: string, length: number, cookie: string, extra = "") =>
    `POST ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: ${STACK_ORIGIN}\r\nX-Amber-Request: 1\r\nCookie: ${cookie}\r\n` +
    `Content-Type: ${contentType}\r\nContent-Length: ${length}\r\n${extra}Connection: close\r\n\r\n`;

  async function expectCut(port: number, head: string, body: Buffer): Promise<void> {
    const { socket, closed } = rawRequest(port, head);
    socket.write(body);
    const started = Date.now();
    const answer = await closed;
    // Cut by the server: no response, after the stall timeout.
    expect(answer).toBe("");
    expect(Date.now() - started).toBeGreaterThanOrEqual(STALL_MS * 0.75);
  }

  it("media upload: the connection is cut and the partial file removed", async () => {
    const { stack, port } = await stackOnPort();
    const boundary = "----amberstall";
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="clip.mp4"\r\nContent-Type: application/octet-stream\r\n\r\n`),
      Buffer.alloc(256 * 1024, 7),
    ]);
    await expectCut(port, headOf("/api/contents/upload", `multipart/form-data; boundary=${boundary}`, 64 * 1024 * 1024, stack.adminCookie), body);
    await vi.waitFor(() => expect(partials(stack.dataDir)).toEqual([]), { timeout: 5000 });
    expect(filesUnder(join(stack.dataDir, "assets"))).toEqual([]);
    const list = await stack.send({ method: "GET", url: "/api/contents" }, stack.adminCookie);
    expect((list.json() as { items: unknown[] }).items).toEqual([]);
  });

  it("figure upload: the connection is cut and the scratch file removed", async () => {
    const { stack, port, userId } = await stackOnPort();
    const contentId = "01STALLCONTENT000000000000";
    stack.composition.repository.withTransaction((scope) => {
      scope.contents.insert({ id: contentId, userId, source: { kind: "local" }, processingStatus: "succeeded", createdAt: 1, updatedAt: 1 });
    });
    const boundary = "----amberstall";
    const meta = JSON.stringify({ placement: { displayMs: 1200, anchor: null, sortKey: 0 }, widthRatio: 0.4 });
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="meta"\r\n\r\n${meta}\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\nContent-Type: application/octet-stream\r\n\r\n`),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(64 * 1024, 5),
    ]);
    await expectCut(port, headOf(`/api/contents/${contentId}/figures/upload`, `multipart/form-data; boundary=${boundary}`, 4 * 1024 * 1024, stack.adminCookie), body);
    await vi.waitFor(() => expect(filesUnder(join(stack.dataDir, FIGURE_SCRATCH_DIR))).toEqual([]), { timeout: 5000 });
    expect(partials(stack.dataDir)).toEqual([]);
    const figures = await stack.send({ method: "GET", url: `/api/contents/${contentId}/figures` }, stack.adminCookie);
    expect(figures.statusCode).toBe(200);
    expect(figures.json()).toMatchObject({ items: [], recentlyDeleted: [] });
  });

  it("content pack import: the connection is cut, the staging removed and no import left running", async () => {
    const { stack, port } = await stackOnPort();
    const head = headOf("/api/content-packs/imports/upload", "application/octet-stream", 64 * 1024 * 1024, stack.adminCookie, `X-Amber-Filename: ${encodeURIComponent("stall.amberpack")}\r\n`);
    await expectCut(port, head, Buffer.alloc(512 * 1024, 9));
    const importsDir = join(stack.dataDir, "tmp", "content-packs", "imports");
    await vi.waitFor(async () => {
      const active = (await stack.send({ method: "GET", url: "/api/content-packs/active" }, stack.adminCookie)).json() as { importJobId?: string };
      expect(active.importJobId).toBeUndefined();
      expect(existsSync(importsDir) ? readdirSync(importsDir) : []).toEqual([]);
    }, { timeout: 5000 });
  });
});
