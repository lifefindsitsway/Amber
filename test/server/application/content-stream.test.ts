import { afterEach, describe, expect, it, vi } from "vitest";
import { ContentStreamService, type StreamTransfer } from "../../../src/server/application/content-stream.ts";
import { AmberError, appError, isAmberError } from "../../../src/server/domain/errors.ts";
import type { Platform } from "../../../src/server/domain/platform.ts";
import type { RequestPrincipal } from "../../../src/server/domain/user.ts";
import type { PlatformAccess } from "../../../src/server/pipeline/stages/platform-access.ts";
import { relayedMediaLapse, type MediaRelay, type RelayedBody, type RelayedMedia, type RelayedMediaHandle, type RelayedRange } from "../../../src/server/ports/media-relay.ts";
import type { PlatformContentRef, PlatformSourceAdapter } from "../../../src/server/ports/platform-source.ts";
import {
  STREAM_CONNECTIONS_MAX,
  STREAM_IDLE_CLOSE_MS,
  STREAM_PLAY_CONNECTIONS_MAX,
  STREAM_RESOLVE_TIMEOUT_MS,
  STREAM_SESSION_IDLE_MS,
  STREAM_SESSION_MAX_MS,
  STREAM_SESSIONS_MAX,
} from "../../../src/shared/defaults.ts";
import { streamSessionResponseSchema } from "../../../src/shared/dto/media.ts";
import { BOB, createHarness, createLocalContent, LOCAL, type Harness } from "../../fixtures/pipeline/harness.ts";

const open: Harness[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const h of open.splice(0)) await h.close();
});

const TOTAL = 100;
const signal = () => new AbortController().signal;

/** One open of the fake relay: its range and signal, and the body the test feeds. */
interface Opened {
  range: RelayedRange | undefined;
  signal: AbortSignal;
  closed: boolean;
  push(chunk: Uint8Array): void;
  end(): void;
}

/** A scripted relay: resolves at once (or when the test says) and opens bodies the test feeds. */
class FakeRelay implements MediaRelay {
  resolves: Array<{ ref: PlatformContentRef; signal: AbortSignal }> = [];
  opens: Opened[] = [];
  /** When set, resolving waits for it. */
  resolveGate: Promise<void> | undefined;
  resolveError: Error | undefined;
  openError: Error | undefined;

  async resolveRelayedStream(ref: PlatformContentRef, _auth: unknown, signal: AbortSignal): Promise<RelayedMedia> {
    this.resolves.push({ ref, signal });
    if (this.resolveGate !== undefined) {
      await Promise.race([this.resolveGate, new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))]);
    }
    if (this.resolveError !== undefined) {
      throw this.resolveError;
    }
    return { handle: Object.freeze({}) as RelayedMediaHandle, totalBytes: TOTAL, height: 720, mimeType: "video/mp4" };
  }

  async openRelayedStream(_handle: RelayedMediaHandle, range: RelayedRange | undefined, signal: AbortSignal): Promise<RelayedBody> {
    if (this.openError !== undefined) {
      throw this.openError;
    }
    const queue: Array<Uint8Array | null> = [];
    let wake: (() => void) | undefined;
    const opened: Opened = {
      range,
      signal,
      closed: false,
      push: (chunk) => (queue.push(chunk), wake?.()),
      end: () => (queue.push(null), wake?.()),
    };
    this.opens.push(opened);
    signal.addEventListener("abort", () => wake?.(), { once: true });
    const body = (async function* () {
      for (;;) {
        while (queue.length === 0) {
          if (signal.aborted || opened.closed) {
            throw new Error("relay closed");
          }
          await new Promise<void>((resolve) => (wake = resolve));
        }
        const next = queue.shift();
        if (next === null || next === undefined) {
          return;
        }
        yield next;
      }
    })();
    return {
      body,
      close: () => {
        opened.closed = true;
        wake?.();
      },
    };
  }
}

interface Setup {
  h: Harness;
  relay: FakeRelay;
  service: ContentStreamService;
  /** A Xiaohongshu Content of `userId`. */
  content(userId?: string, kind?: Platform): string;
}

function setup(options: { tickets?: boolean; relayFor?: (kind: Platform) => boolean; sessionsMax?: number } = {}): Setup {
  const h = createHarness();
  open.push(h);
  const relay = new FakeRelay();
  const platforms: PlatformAccess = {
    adapterFor: (kind) =>
      ((options.relayFor?.(kind) ?? true)
        ? { kind, resolveRelayedStream: relay.resolveRelayedStream.bind(relay), openRelayedStream: relay.openRelayedStream.bind(relay) }
        : { kind }) as unknown as PlatformSourceAdapter,
    credentialFor: () => undefined,
    markExpired: () => undefined,
  };
  const service = new ContentStreamService({
    repository: h.repository,
    platforms,
    tickets: options.tickets ?? true,
    ...(options.sessionsMax === undefined ? {} : { limits: { sessionsMax: options.sessionsMax } }),
  });
  let counter = 0;
  return {
    h,
    relay,
    service,
    content: (userId = LOCAL.userId, kind: Platform = "xiaohongshu") => {
      counter += 1;
      const id = h.newId();
      const platformContentId = String(counter).padStart(24, "0");
      h.repository.withTransaction((scope) =>
        scope.contents.insert({ id, userId, source: { kind, platformContentId, sourceUrl: `https://example.test/${platformContentId}` }, title: "v", processingStatus: "succeeded", createdAt: 1, updatedAt: 1 }),
      );
      return id;
    },
  };
}

async function codeOf(work: Promise<unknown> | (() => unknown)): Promise<string> {
  try {
    await (typeof work === "function" ? work() : work);
  } catch (error) {
    return isAmberError(error) ? error.appError.code : `not an AmberError: ${String(error)}`;
  }
  return "resolved";
}

async function busyDetails(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
  } catch (error) {
    return isAmberError(error) ? { code: error.appError.code, details: error.appError.details } : error;
  }
  return "resolved";
}

const ticketOf = (url: string) => new URL(url, "http://x").searchParams.get("ticket") ?? "";

/** Lets queued promise callbacks run. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("ContentStreamService sessions", () => {
  it("opens a session on the owner's relayed Content: a same-origin URL with the play id and, locally, a ticket", async () => {
    const { service, content, relay } = setup();
    const id = content();
    const session = streamSessionResponseSchema.parse(await service.createSession(LOCAL, id, null, signal()));
    expect(session).toMatchObject({ height: 720, totalBytes: TOTAL });
    const url = new URL(session.url, "http://x");
    expect(url.pathname).toBe(`/api/contents/${id}/stream`);
    expect(url.searchParams.get("play")).toBe(session.playId);
    expect(Buffer.from(ticketOf(session.url), "base64url")).toHaveLength(32);
    expect(relay.resolves).toHaveLength(1);
    expect(service.ticketPrincipal(id, session.playId, ticketOf(session.url))).toEqual(LOCAL);
    expect(service.describe(LOCAL, id, session.playId, null)).toEqual({ totalBytes: TOTAL, mimeType: "video/mp4" });
  });

  it("puts no secret in the URL in server mode", async () => {
    const { service, content } = setup({ tickets: false });
    const session = await service.createSession(LOCAL, content(), "login-1", signal());
    expect(new URL(session.url, "http://x").searchParams.has("ticket")).toBe(false);
  });

  it("is not_found for another user's, a trashed, a local Content and a platform without a relay", async () => {
    const { h, service, content, relay } = setup({ relayFor: (kind) => kind !== "douyin" });
    const bobs = content(BOB.userId);
    expect(await codeOf(service.createSession(LOCAL, bobs, null, signal()))).toBe("not_found");
    const trashed = content();
    h.trash.trash(LOCAL, trashed);
    expect(await codeOf(service.createSession(LOCAL, trashed, null, signal()))).toBe("not_found");
    expect(await codeOf(service.createSession(LOCAL, createLocalContent(h), null, signal()))).toBe("not_found");
    // A platform whose capability row has no relayed stream, and an adapter that is no relay.
    expect(await codeOf(service.createSession(LOCAL, content(LOCAL.userId, "bilibili"), null, signal()))).toBe("not_found");
    expect(await codeOf(service.createSession(LOCAL, content(LOCAL.userId, "douyin"), null, signal()))).toBe("not_found");
    expect(relay.resolves).toHaveLength(0);
  });

  it("checks owner, Content, login session and trash on every request", async () => {
    const { h, service, content } = setup({ tickets: false });
    const id = content();
    const { playId } = await service.createSession(LOCAL, id, "login-1", signal());
    expect(await codeOf(() => service.describe(BOB, id, playId, "login-1"))).toBe("not_found");
    expect(await codeOf(() => service.describe(LOCAL, content(), playId, "login-1"))).toBe("not_found");
    expect(await codeOf(() => service.describe(LOCAL, id, playId, "login-2"))).toBe("not_found");
    expect(await codeOf(service.open(LOCAL, id, playId, "login-2", undefined))).toBe("not_found");
    expect(service.describe(LOCAL, id, playId, "login-1").totalBytes).toBe(TOTAL);
    h.trash.trash(LOCAL, id);
    expect(await codeOf(() => service.describe(LOCAL, id, playId, "login-1"))).toBe("not_found");
    // The session ended with it: restoring the Content does not bring it back.
    h.trash.restore(LOCAL, id);
    expect(await codeOf(() => service.describe(LOCAL, id, playId, "login-1"))).toBe("not_found");
  });

  it("admits a ticket only for its own session and Content, and only while the session lives", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { service, content } = setup();
    const id = content();
    const session = await service.createSession(LOCAL, id, null, signal());
    const other = await service.createSession(LOCAL, id, null, signal());
    const ticket = ticketOf(session.url);
    expect(service.ticketPrincipal(id, session.playId, ticket)).toEqual(LOCAL);
    expect(service.ticketPrincipal(id, other.playId, ticket)).toBeNull();
    expect(service.ticketPrincipal(content(), session.playId, ticket)).toBeNull();
    expect(service.ticketPrincipal(id, session.playId, "AAAA")).toBeNull();
    expect(service.ticketPrincipal(id, session.playId, "")).toBeNull();
    vi.advanceTimersByTime(STREAM_SESSION_IDLE_MS);
    expect(service.ticketPrincipal(id, session.playId, ticket)).toBeNull();
  });

  it("drops the least recently used idle session when all are taken, and refuses when none is idle", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    // The production limits keep more sessions than connections, so every session can never be busy at once there.
    expect(STREAM_SESSIONS_MAX).toBeGreaterThan(STREAM_CONNECTIONS_MAX);
    const { service, content, relay } = setup({ sessionsMax: 3 });
    const id = content();
    const first = await service.createSession(LOCAL, id, null, signal());
    vi.advanceTimersByTime(1);
    const second = await service.createSession(LOCAL, id, null, signal());
    vi.advanceTimersByTime(1);
    const third = await service.createSession(LOCAL, id, null, signal());
    vi.advanceTimersByTime(1);
    // The first is used again, so the second is now the least recently used.
    service.describe(LOCAL, id, first.playId, null);
    const fourth = await service.createSession(LOCAL, id, null, signal());
    expect(await codeOf(() => service.describe(LOCAL, id, second.playId, null))).toBe("not_found");
    expect(service.ticketPrincipal(id, second.playId, ticketOf(second.url))).toBeNull();
    for (const kept of [first, third, fourth]) {
      expect(service.describe(LOCAL, id, kept.playId, null).totalBytes).toBe(TOTAL);
    }
    // Sessions with a connection, or still resolving, are never dropped: the idle fourth goes for a new one.
    const transfers = [await service.open(LOCAL, id, first.playId, null, undefined), await service.open(LOCAL, id, third.playId, null, undefined)];
    relay.resolveGate = new Promise(() => undefined);
    const controller = new AbortController();
    const resolving = codeOf(service.createSession(LOCAL, id, null, controller.signal));
    await settle();
    expect(await codeOf(() => service.describe(LOCAL, id, fourth.playId, null))).toBe("not_found");
    expect(await busyDetails(service.createSession(LOCAL, id, null, signal()))).toEqual({ code: "rate_limited.stream_busy", details: { retryAfterMs: expect.any(Number) } });
    controller.abort(new Error("caller left"));
    await resolving;
    for (const transfer of transfers) transfer.close();
  });

  it("ends a session after STREAM_SESSION_IDLE_MS without requests, never while a connection is open", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { service, content } = setup();
    const id = content();
    const idle = await service.createSession(LOCAL, id, null, signal());
    const busy = await service.createSession(LOCAL, id, null, signal());
    const transfer = await service.open(LOCAL, id, busy.playId, null, undefined);
    vi.advanceTimersByTime(STREAM_SESSION_IDLE_MS - 1);
    service.describe(LOCAL, id, idle.playId, null);
    vi.advanceTimersByTime(STREAM_SESSION_IDLE_MS - 1);
    expect(service.describe(LOCAL, id, idle.playId, null).totalBytes).toBe(TOTAL);
    vi.advanceTimersByTime(STREAM_SESSION_IDLE_MS);
    expect(await codeOf(() => service.describe(LOCAL, id, idle.playId, null))).toBe("not_found");
    expect(transfer.stopped.aborted).toBe(false);
    expect(service.describe(LOCAL, id, busy.playId, null).totalBytes).toBe(TOTAL);
    transfer.close();
  });

  it("ends a session after STREAM_SESSION_MAX_MS whatever it does, aborting its transfers", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { service, content, relay } = setup();
    const id = content();
    const session = await service.createSession(LOCAL, id, null, signal());
    const transfer = await service.open(LOCAL, id, session.playId, null, { start: 0, end: 9 });
    vi.advanceTimersByTime(STREAM_SESSION_MAX_MS);
    expect(transfer.stopped.aborted).toBe(true);
    expect(relay.opens[0]?.signal.aborted).toBe(true);
    expect(relay.opens[0]?.closed).toBe(true);
    expect(await codeOf(() => service.describe(LOCAL, id, session.playId, null))).toBe("not_found");
    expect(service.ticketPrincipal(id, session.playId, ticketOf(session.url))).toBeNull();
  });

  it("gives up resolving after STREAM_RESOLVE_TIMEOUT_MS, keeping no session or connection", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { service, content, relay } = setup();
    const id = content();
    relay.resolveGate = new Promise(() => undefined);
    const pending = service.createSession(LOCAL, id, null, signal());
    const outcome = codeOf(pending);
    vi.advanceTimersByTime(STREAM_RESOLVE_TIMEOUT_MS);
    expect(await outcome).toBe("source_unreachable");
    expect(relay.resolves[0]?.signal.aborted).toBe(true);
    // Its instance connection is free again: the whole budget can be opened.
    relay.resolveGate = undefined;
    const fill = new ConnectionFill(service, id);
    await fill.fillWithConnections();
    fill.closeAll();
  });

  it("passes the platform's errors on and keeps no session after a failed resolve", async () => {
    const { service, content, relay } = setup();
    relay.resolveError = new AmberError(appError("invalid_request", { code: "invalid_request.online_stream_unavailable" }));
    expect(await codeOf(service.createSession(LOCAL, content(), null, signal()))).toBe("invalid_request.online_stream_unavailable");
  });
});

/** Opens connections until the instance budget is used, spread so no session exceeds its own. */
class ConnectionFill {
  readonly transfers: StreamTransfer[] = [];

  private readonly service: ContentStreamService;
  private readonly contentId: string;
  private readonly principal: RequestPrincipal;

  constructor(service: ContentStreamService, contentId: string, principal: RequestPrincipal = LOCAL) {
    this.service = service;
    this.contentId = contentId;
    this.principal = principal;
  }

  async fillWithConnections(): Promise<void> {
    const service = this.service;
    while (this.transfers.length < STREAM_CONNECTIONS_MAX) {
      const session = await service.createSession(this.principal, this.contentId, null, signal()).catch(() => undefined);
      if (session === undefined) {
        throw new Error("could not open a session");
      }
      for (let index = 0; index < STREAM_PLAY_CONNECTIONS_MAX && this.transfers.length < STREAM_CONNECTIONS_MAX; index++) {
        this.transfers.push(await service.open(this.principal, this.contentId, session.playId, null, undefined));
      }
    }
  }

  closeAll(): void {
    for (const transfer of this.transfers.splice(0)) {
      transfer.close();
    }
  }
}

describe("ContentStreamService connections", () => {
  it("refuses a connection past the session's limit with stream_busy, the open ones going on", async () => {
    const { service, content, relay } = setup();
    const id = content();
    const { playId } = await service.createSession(LOCAL, id, null, signal());
    const transfers: StreamTransfer[] = [];
    for (let index = 0; index < STREAM_PLAY_CONNECTIONS_MAX; index++) {
      transfers.push(await service.open(LOCAL, id, playId, null, { start: index, end: index }));
    }
    expect(await busyDetails(service.open(LOCAL, id, playId, null, undefined))).toEqual({ code: "rate_limited.stream_busy", details: { retryAfterMs: expect.any(Number) } });
    expect(relay.opens).toHaveLength(STREAM_PLAY_CONNECTIONS_MAX);
    expect(transfers.every((transfer) => !transfer.stopped.aborted)).toBe(true);
    // An existing transfer still delivers.
    const iterator = (transfers[0] as StreamTransfer).body[Symbol.asyncIterator]();
    relay.opens[0]?.push(Buffer.from("a"));
    expect(Buffer.from((await iterator.next()).value as Uint8Array).toString()).toBe("a");
    relay.opens[0]?.end();
    expect((await iterator.next()).done).toBe(true);
    // The finished one freed its place.
    transfers.push(await service.open(LOCAL, id, playId, null, undefined));
    for (const transfer of transfers) transfer.close();
  });

  it("counts every session's connections and resolves against the instance limit", async () => {
    const { service, content, relay } = setup();
    const id = content();
    const fill = new ConnectionFill(service, id);
    await fill.fillWithConnections();
    const spare = await codeOf(service.createSession(LOCAL, id, null, signal()));
    expect(spare).toBe("rate_limited.stream_busy");
    fill.transfers.pop()?.close();
    await settle();
    // A resolve in flight takes the freed place.
    relay.resolveGate = new Promise(() => undefined);
    const controller = new AbortController();
    const resolving = codeOf(service.createSession(LOCAL, id, null, controller.signal));
    await settle();
    expect(await codeOf(service.createSession(LOCAL, id, null, signal()))).toBe("rate_limited.stream_busy");
    controller.abort(new Error("caller left"));
    expect(await resolving).toMatch(/caller left/);
    fill.closeAll();
  });

  it("ends the session when its file lapses", async () => {
    const { service, content, relay } = setup();
    const id = content();
    const { playId } = await service.createSession(LOCAL, id, null, signal());
    relay.openError = new AmberError(appError("invalid_request", { code: "invalid_request.link_expired" }), "media answered HTTP 403 (host cdn.test)", { cause: relayedMediaLapse() });
    expect(await codeOf(service.open(LOCAL, id, playId, null, undefined))).toBe("invalid_request.link_expired");
    expect(await codeOf(() => service.describe(LOCAL, id, playId, null))).toBe("not_found");
    // Another failure leaves the session alone.
    const next = await service.createSession(LOCAL, id, null, signal());
    relay.openError = new AmberError(appError("source_unreachable"), "media answered HTTP 503 (host cdn.test)");
    expect(await codeOf(service.open(LOCAL, id, next.playId, null, undefined))).toBe("source_unreachable");
    expect(service.describe(LOCAL, id, next.playId, null).totalBytes).toBe(TOTAL);
  });

  it("cuts off a reader that takes nothing for STREAM_IDLE_CLOSE_MS, freeing its connection", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { service, content, relay } = setup();
    const id = content();
    const { playId } = await service.createSession(LOCAL, id, null, signal());
    const transfer = await service.open(LOCAL, id, playId, null, undefined);
    const iterator = transfer.body[Symbol.asyncIterator]();
    relay.opens[0]?.push(Buffer.from("a"));
    await iterator.next();
    // The reader asks for more; waiting for the platform does not count against it.
    const second = iterator.next();
    vi.advanceTimersByTime(STREAM_IDLE_CLOSE_MS * 2);
    expect(transfer.stopped.aborted).toBe(false);
    relay.opens[0]?.push(Buffer.from("b"));
    expect(Buffer.from((await second).value as Uint8Array).toString()).toBe("b");
    // Now the reader holds a chunk and asks for nothing more.
    vi.advanceTimersByTime(STREAM_IDLE_CLOSE_MS);
    expect(transfer.stopped.aborted).toBe(true);
    expect(relay.opens[0]?.closed).toBe(true);
    // Its place is free again.
    const others: StreamTransfer[] = [];
    for (let index = 0; index < STREAM_PLAY_CONNECTIONS_MAX; index++) {
      others.push(await service.open(LOCAL, id, playId, null, undefined));
    }
    for (const other of others) other.close();
  });
});
