import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  STREAM_CONNECTIONS_MAX,
  STREAM_IDLE_CLOSE_MS,
  STREAM_PLAY_CONNECTIONS_MAX,
  STREAM_RESOLVE_TIMEOUT_MS,
  STREAM_SESSION_IDLE_MS,
  STREAM_SESSION_MAX_MS,
  STREAM_SESSIONS_MAX,
} from "../../shared/defaults.ts";
import type { StreamSessionResponse } from "../../shared/dto/media.ts";
import { platformCapabilities } from "../../shared/platforms.ts";
import { amberError, isAmberError } from "../domain/errors.ts";
import { isPlatform, type Platform } from "../domain/platform.ts";
import type { RequestPrincipal } from "../domain/user.ts";
import type { Logger } from "../ports/logger.ts";
import { isRelayedMediaLapse, mediaRelayOf, type MediaRelay, type RelayedBody, type RelayedMedia, type RelayedRange } from "../ports/media-relay.ts";
import type { Repository } from "../ports/repository.ts";
import { platformTarget, type PlatformAccess } from "../pipeline/stages/platform-access.ts";

/**
 * How long a refused caller is told to wait. Connections end within moments of a seek or a
 * pause, so a short wait is enough; the player retries on its own schedule anyway.
 */
const BUSY_RETRY_AFTER_MS = 1000;
/** Bytes of randomness in a play id and in a ticket (a ticket is 256 bits). */
const PLAY_ID_BYTES = 16;
const TICKET_BYTES = 32;

export interface ContentStreamServiceOptions {
  repository: Repository;
  /** The platform adapters and logins; a Content plays online only through an adapter that is a relay. */
  platforms: PlatformAccess;
  /**
   * Local mode: the player's URL carries a one-off ticket, since the desktop WebView cannot
   * send the sidecar token with a media request. Server mode uses the session cookie only.
   */
  tickets: boolean;
  logger?: Logger;
  now?: () => number;
  /** Tests only: smaller limits than the production defaults. */
  limits?: Partial<StreamLimits>;
}

interface StreamLimits {
  sessionsMax: number;
  connectionsMax: number;
  playConnectionsMax: number;
}

/** A play session as the request that opened it may use it. */
interface PlaySession {
  readonly playId: string;
  readonly principal: RequestPrincipal;
  readonly contentId: string;
  readonly platform: Platform;
  /** Server mode: the login session that opened it; every request must come from the same one. */
  readonly loginSession: string | null;
  readonly ticket: Buffer | undefined;
  readonly relay: MediaRelay;
  /** Absent while the stream is being resolved. */
  media: RelayedMedia | undefined;
  /** Aborts the resolve in flight, then each open connection. */
  readonly controllers: Set<AbortController>;
  /** Upstream connections open now (the resolve is not one of them). */
  connections: number;
  lastUsedAt: number;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
  maxTimer: ReturnType<typeof setTimeout> | undefined;
}

/** One relayed response in progress. */
export interface StreamTransfer {
  readonly body: AsyncIterable<Uint8Array>;
  /** Aborts when the transfer must stop early: the reader stalled, the session ended or lapsed. */
  readonly stopped: AbortSignal;
  /** Ends the transfer and drops the platform connection; safe to call more than once. */
  close(): void;
}

function sessionEnded(): Error {
  return amberError("not_found", "play session not found");
}

function busy(): Error {
  return amberError("rate_limited", "online stream connections or play sessions are all in use", {
    code: "rate_limited.stream_busy",
    details: { retryAfterMs: BUSY_RETRY_AFTER_MS },
  });
}

/**
 * Online play of platform videos the server relays (`POST /api/contents/:id/stream-session`,
 * `GET | HEAD /api/contents/:id/stream`): play sessions, their ownership and tickets, and the
 * connection limits. Each session pins the one file its creation resolved; when the platform
 * stops serving it the session ends and the player opens a new one, so bytes of two
 * resolutions never meet in one player. Sessions live in memory only.
 */
export class ContentStreamService {
  private readonly options: ContentStreamServiceOptions;
  private readonly now: () => number;
  private readonly limits: StreamLimits;
  private readonly sessions = new Map<string, PlaySession>();
  /** Upstream connections of the instance, resolves included. */
  private active = 0;

  constructor(options: ContentStreamServiceOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.limits = { sessionsMax: STREAM_SESSIONS_MAX, connectionsMax: STREAM_CONNECTIONS_MAX, playConnectionsMax: STREAM_PLAY_CONNECTIONS_MAX, ...options.limits };
  }

  /**
   * Opens a play session: the Content must be the caller's, outside the trash and from a
   * platform that relays streams (else `not_found`). The stream is resolved and probed once,
   * within `STREAM_RESOLVE_TIMEOUT_MS`; that resolve takes an instance connection. When the
   * sessions are all taken, the least recently used one without connections is dropped; when
   * none is idle, or no connection is free, `rate_limited.stream_busy`.
   */
  async createSession(principal: RequestPrincipal, contentId: string, loginSession: string | null, signal: AbortSignal): Promise<StreamSessionResponse> {
    signal.throwIfAborted();
    const owner = principal.userId;
    const content = this.options.repository.withTransaction((scope) => scope.contents.get(owner, contentId));
    const target = content === undefined ? undefined : platformTarget(this.options.platforms, content);
    const platform = content?.source.kind;
    const relay = target === undefined ? undefined : mediaRelayOf(target.adapter);
    if (target === undefined || relay === undefined || platform === undefined || !isPlatform(platform) || !platformCapabilities(platform).relayedStream) {
      throw amberError("not_found", "the content has no relayed online stream");
    }
    // Checked before making room, so a refusal does not also drop someone's paused session.
    if (this.active >= this.limits.connectionsMax) {
      throw busy();
    }
    this.makeRoom();
    const ticket = this.options.tickets ? randomBytes(TICKET_BYTES) : undefined;
    const session: PlaySession = {
      playId: randomBytes(PLAY_ID_BYTES).toString("base64url"),
      principal,
      contentId,
      platform,
      loginSession,
      ticket,
      relay,
      media: undefined,
      controllers: new Set(),
      connections: 0,
      lastUsedAt: this.now(),
      idleTimer: undefined,
      maxTimer: undefined,
    };
    const controller = new AbortController();
    session.controllers.add(controller);
    this.sessions.set(session.playId, session);
    this.active += 1;
    const timedOut = amberError("source_unreachable", "resolving the online stream timed out");
    const timer = setTimeout(() => controller.abort(timedOut), STREAM_RESOLVE_TIMEOUT_MS);
    const onCallerAbort = (): void => controller.abort(signal.reason);
    signal.addEventListener("abort", onCallerAbort, { once: true });
    try {
      session.media = await relay.resolveRelayedStream(target.ref, target.auth, controller.signal);
      controller.signal.throwIfAborted();
    } catch (error) {
      // Read before `end`, which aborts the controller itself.
      const thrown: unknown = controller.signal.aborted ? controller.signal.reason : error;
      this.end(session);
      throw thrown;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onCallerAbort);
      session.controllers.delete(controller);
      this.active -= 1;
    }
    // The Content may have gone to the trash while the platform was asked.
    if (this.sessions.get(session.playId) !== session || this.options.repository.withTransaction((scope) => scope.contents.get(owner, contentId)) === undefined) {
      this.end(session);
      throw sessionEnded();
    }
    session.lastUsedAt = this.now();
    session.maxTimer = unref(setTimeout(() => this.end(session), STREAM_SESSION_MAX_MS));
    this.armIdle(session);
    const query = `play=${session.playId}${ticket === undefined ? "" : `&ticket=${ticket.toString("base64url")}`}`;
    return {
      url: `/api/contents/${encodeURIComponent(contentId)}/stream?${query}`,
      playId: session.playId,
      height: session.media.height,
      totalBytes: session.media.totalBytes,
    };
  }

  /**
   * Local mode: the principal a ticket stands for, or `null`. A ticket opens only its own
   * session's stream of its own Content, and only while the session lives.
   */
  ticketPrincipal(contentId: string, playId: string, ticket: string): RequestPrincipal | null {
    const session = this.sessions.get(playId);
    if (session?.ticket === undefined || session.media === undefined || session.contentId !== contentId) {
      return null;
    }
    const presented = Buffer.from(ticket, "base64url");
    return presented.length === session.ticket.length && timingSafeEqual(presented, session.ticket) ? session.principal : null;
  }

  /** The pinned length and type, for a HEAD or for deciding a range; the platform is not asked. */
  describe(principal: RequestPrincipal, contentId: string, playId: string, loginSession: string | null): { totalBytes: number; mimeType: string } {
    const session = this.lookup(principal, contentId, playId, loginSession);
    const media = session.media as RelayedMedia;
    session.lastUsedAt = this.now();
    if (session.connections === 0) {
      this.armIdle(session);
    }
    return { totalBytes: media.totalBytes, mimeType: media.mimeType };
  }

  /**
   * Opens `range` of the session's file (the whole file when absent). Takes one instance
   * connection and one of the session's; when either is used up the request is refused with
   * `rate_limited.stream_busy` and the open ones go on. A file the platform no longer serves
   * ends the session.
   */
  async open(principal: RequestPrincipal, contentId: string, playId: string, loginSession: string | null, range: RelayedRange | undefined): Promise<StreamTransfer> {
    const session = this.lookup(principal, contentId, playId, loginSession);
    const media = session.media as RelayedMedia;
    if (this.active >= this.limits.connectionsMax || session.connections >= this.limits.playConnectionsMax) {
      throw busy();
    }
    const controller = new AbortController();
    session.controllers.add(controller);
    session.connections += 1;
    this.active += 1;
    this.disarmIdle(session);
    let released = false;
    const release = (): void => {
      if (released) {
        return;
      }
      released = true;
      session.controllers.delete(controller);
      session.connections -= 1;
      this.active -= 1;
      session.lastUsedAt = this.now();
      if (session.connections === 0 && this.sessions.get(session.playId) === session) {
        this.armIdle(session);
      }
    };
    let relayed: RelayedBody;
    try {
      relayed = await session.relay.openRelayedStream(media.handle, range, controller.signal);
    } catch (error) {
      release();
      if (controller.signal.aborted) {
        throw controller.signal.reason;
      }
      this.noteFailure(session, error, 0);
      throw error;
    }
    if (controller.signal.aborted) {
      relayed.close();
      release();
      throw controller.signal.reason;
    }
    const close = (): void => {
      relayed.close();
      release();
    };
    controller.signal.addEventListener("abort", close, { once: true });
    return { body: this.pump(session, relayed, controller, close), stopped: controller.signal, close: () => controller.abort(sessionEnded()) };
  }

  /** Ends every session and its transfers. */
  closeAll(): void {
    for (const session of [...this.sessions.values()]) {
      this.end(session);
    }
  }

  /**
   * Passes the relayed bytes on. While a chunk waits for the reader to take it the reader
   * has `STREAM_IDLE_CLOSE_MS`; a reader that takes nothing for longer (a paused player
   * holding the connection) is cut off, freeing the connection.
   */
  private async *pump(session: PlaySession, relayed: RelayedBody, controller: AbortController, close: () => void): AsyncGenerator<Uint8Array> {
    let sent = 0;
    let idle: ReturnType<typeof setTimeout> | undefined;
    // A transfer stopped while the reader holds a chunk never resumes this generator.
    controller.signal.addEventListener("abort", () => clearTimeout(idle), { once: true });
    try {
      for await (const chunk of relayed.body) {
        idle = unref(setTimeout(() => controller.abort(amberError("source_unreachable", "the reader stopped reading")), STREAM_IDLE_CLOSE_MS));
        yield chunk;
        clearTimeout(idle);
        sent += chunk.byteLength;
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        this.noteFailure(session, error, sent);
      }
      throw error;
    } finally {
      clearTimeout(idle);
      close();
    }
  }

  /** The caller's live session of this Content, the Content still the caller's and outside the trash; else `not_found`. */
  private lookup(principal: RequestPrincipal, contentId: string, playId: string, loginSession: string | null): PlaySession {
    const session = this.sessions.get(playId);
    if (session === undefined || session.media === undefined || session.principal.userId !== principal.userId || session.contentId !== contentId || session.loginSession !== loginSession) {
      throw sessionEnded();
    }
    if (this.options.repository.withTransaction((scope) => scope.contents.get(principal.userId, contentId)) === undefined) {
      this.end(session);
      throw sessionEnded();
    }
    return session;
  }

  /** A lapsed file ends the session; any failure is logged by platform and code only (the message names the host, never an address). */
  private noteFailure(session: PlaySession, error: unknown, sentBytes: number): void {
    const lapsed = isRelayedMediaLapse(error);
    if (lapsed) {
      this.end(session);
    }
    this.options.logger?.warn(lapsed ? "online_stream_lapsed" : "online_stream_failed", {
      platform: session.platform,
      code: isAmberError(error) ? error.appError.code : "internal",
      error: error instanceof Error ? error.message : String(error),
      sentBytes,
    });
  }

  /** Room for one more session: the least recently used one without connections or a resolve goes when all are taken. */
  private makeRoom(): void {
    if (this.sessions.size < this.limits.sessionsMax) {
      return;
    }
    let oldest: PlaySession | undefined;
    for (const session of this.sessions.values()) {
      if (session.media !== undefined && session.connections === 0 && (oldest === undefined || session.lastUsedAt < oldest.lastUsedAt)) {
        oldest = session;
      }
    }
    if (oldest === undefined) {
      throw busy();
    }
    this.end(oldest);
  }

  /** Drops the session with its ticket and aborts its resolve and transfers. */
  private end(session: PlaySession): void {
    if (this.sessions.get(session.playId) === session) {
      this.sessions.delete(session.playId);
    }
    this.disarmIdle(session);
    if (session.maxTimer !== undefined) {
      clearTimeout(session.maxTimer);
      session.maxTimer = undefined;
    }
    for (const controller of [...session.controllers]) {
      controller.abort(sessionEnded());
    }
  }

  private armIdle(session: PlaySession): void {
    this.disarmIdle(session);
    session.idleTimer = unref(setTimeout(() => this.end(session), STREAM_SESSION_IDLE_MS));
  }

  private disarmIdle(session: PlaySession): void {
    if (session.idleTimer !== undefined) {
      clearTimeout(session.idleTimer);
      session.idleTimer = undefined;
    }
  }
}

/** Timers of play sessions never keep the process alive. */
function unref<T extends ReturnType<typeof setTimeout>>(timer: T): T {
  timer.unref?.();
  return timer;
}
