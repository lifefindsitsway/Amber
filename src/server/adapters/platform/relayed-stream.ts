import { PLATFORM_DOWNLOAD_STALL_TIMEOUT_MS } from "../../../shared/defaults.ts";
import { AmberError, amberError, appError, isAmberError } from "../../domain/errors.ts";
import { relayedMediaLapse, type RelayedBody, type RelayedMedia, type RelayedMediaHandle, type RelayedRange } from "../../ports/media-relay.ts";
import { OutboundHttpError, type OutboundHttpClient, type OutboundResponse } from "../../ports/outbound-http.ts";
import { upstreamHttpStatus } from "../../ports/upstream-status.ts";
import { admitUrl, parseContentRange, strongEtag, walkTo, type MediaRequestHosts } from "./media-request.ts";

/** The only media type relayed: the built-in player plays H.264 MP4 in every build. */
const RELAYED_TYPE = "video/mp4";
/** Statuses that say the pinned address no longer serves the file (an expired signature, a removed file). */
const GONE_STATUSES: ReadonlySet<number> = new Set([403, 404, 410]);
/** Request headers a caller may not set: the relay sends no login and sets ranges and encoding itself. */
const NEVER_SENT: ReadonlySet<string> = new Set(["cookie", "range", "if-range", "accept-encoding"]);

/** One stream an adapter chose for online play, with every address the platform gave for it. */
export interface RelayCandidate {
  urls: readonly string[];
  height: number;
  /** The length the platform's metadata declares, when it does; a different file is refused. */
  declaredBytes?: number;
}

/** Where a platform's media may be requested from, and the headers the platform requires. */
export interface RelaySource extends MediaRequestHosts {
  /** Sent with every hop; never a cookie. */
  headers?: Readonly<Record<string, string>>;
}

/** What the relay takes from its environment; tests replace the clock. */
export interface RelayEnvironment {
  /** How long a request may wait for its response headers or its next body chunk. */
  stallTimeoutMs: number;
  setTimer(callback: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}

const DEFAULT_ENVIRONMENT: RelayEnvironment = {
  stallTimeoutMs: PLATFORM_DOWNLOAD_STALL_TIMEOUT_MS,
  setTimer: (callback, ms) => setTimeout(callback, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** What a handle stands for; kept by the relay, never handed out. */
interface Pinned {
  /** The address that answered the probe, after its redirects. */
  url: URL;
  source: RelaySource;
  totalBytes: number;
  etag?: string;
}

/**
 * The relay both platform adapters share: pins one file of a chosen stream with a one-byte
 * probe, then fetches ranges of exactly that file. Every request goes through the outbound
 * client as `publicOnly`, on the allowed hosts only, redirects checked hop by hop, without a
 * cookie and with `Accept-Encoding: identity`. Errors name the host and status, never an
 * address with its signed query.
 */
export class PlatformMediaRelay {
  private readonly http: OutboundHttpClient;
  private readonly env: RelayEnvironment;
  /** Handles are empty objects; what they stand for lives only here. */
  private readonly pinned = new WeakMap<RelayedMediaHandle, Pinned>();

  constructor(http: OutboundHttpClient, environment: Partial<RelayEnvironment> = {}) {
    this.http = http;
    this.env = { ...DEFAULT_ENVIRONMENT, ...environment };
  }

  /**
   * Probes the candidate's addresses in order with `bytes=0-0` and pins the first that answers
   * a well-formed 206 for an MP4 (of the declared length, when one is declared). When none
   * does, the last address's failure is passed on.
   */
  async pin(candidate: RelayCandidate, source: RelaySource, signal: AbortSignal): Promise<RelayedMedia> {
    let failure: unknown = amberError("source_unreachable", "the stream offers no address on the allowed hosts");
    for (const text of candidate.urls) {
      const url = admitUrl(text, source.allowedHosts);
      if (url === undefined) {
        continue;
      }
      signal.throwIfAborted();
      try {
        const probed = await this.probe(url, source, candidate.declaredBytes, signal);
        const handle = Object.freeze({}) as RelayedMediaHandle;
        this.pinned.set(handle, { url: probed.url, source, totalBytes: probed.totalBytes, ...(probed.etag === undefined ? {} : { etag: probed.etag }) });
        return { handle, totalBytes: probed.totalBytes, height: candidate.height, mimeType: RELAYED_TYPE, ...(probed.etag === undefined ? {} : { etag: probed.etag }) };
      } catch (error) {
        if (signal.aborted || !isAmberError(error)) {
          throw error;
        }
        failure = error;
      }
    }
    throw failure;
  }

  /**
   * Opens `range` of the pinned file (the whole file when absent). The platform must answer
   * 206 with exactly that range of the pinned length, or 200 with the whole file when the
   * whole file was asked for; anything else fails before a byte is passed on.
   */
  async open(handle: RelayedMediaHandle, range: RelayedRange | undefined, signal: AbortSignal): Promise<RelayedBody> {
    const pinned = this.pinned.get(handle);
    if (pinned === undefined) {
      throw new TypeError("the handle was not issued by this relay");
    }
    const wanted = range ?? { start: 0, end: pinned.totalBytes - 1 };
    const whole = wanted.start === 0 && wanted.end === pinned.totalBytes - 1;
    const call = this.call(signal);
    let response: OutboundResponse;
    try {
      response = (await call.walk(pinned.url, pinned.source, `bytes=${wanted.start}-${wanted.end}`)).response;
    } catch (error) {
      call.finish();
      throw this.failure(error, call, signal, pinned.url);
    }
    const host = pinned.url.hostname;
    try {
      checkStatus(response.status, host, whole);
      checkEncoding(response, host);
      if (response.status === 206) {
        const answered = parseContentRange(response.headers.get("content-range"));
        if (answered !== undefined && answered.total !== pinned.totalBytes) {
          throw lapsed(`media length changed (host ${host})`);
        }
        if (answered === undefined || answered.start !== wanted.start || answered.end !== wanted.end) {
          throw unusable(`media answered another range than requested (host ${host})`);
        }
      } else if (parseLength(response.headers.get("content-length")) !== pinned.totalBytes) {
        throw lapsed(`media length changed (host ${host})`);
      }
      if (parseLength(response.headers.get("content-length")) !== wanted.end - wanted.start + 1) {
        throw unusable(`media declared a length that does not fit the range (host ${host})`);
      }
      const etag = strongEtag(response.headers.get("etag"));
      if (pinned.etag !== undefined && etag !== undefined && etag !== pinned.etag) {
        throw lapsed(`media entity tag changed (host ${host})`);
      }
    } catch (error) {
      response.destroy?.();
      call.finish();
      throw error;
    }
    let closed = false;
    const close = (): void => {
      if (!closed) {
        closed = true;
        response.destroy?.();
        call.abort();
        call.finish();
      }
    };
    return { body: this.bodyOf(response, wanted.end - wanted.start + 1, call, close, signal, host), close };
  }

  /** One `bytes=0-0` request: the file's length, its final address and its entity tag. */
  private async probe(url: URL, source: RelaySource, declaredBytes: number | undefined, signal: AbortSignal): Promise<{ url: URL; totalBytes: number; etag?: string }> {
    const call = this.call(signal);
    try {
      const answered = await call.walk(url, source, "bytes=0-0");
      const { response } = answered;
      const host = answered.url.hostname;
      try {
        if (GONE_STATUSES.has(response.status)) {
          throw gone(response.status, host);
        }
        if (response.status !== 206) {
          throw unusable(`media probe answered HTTP ${response.status} (host ${host})`, response.status);
        }
        checkEncoding(response, host);
        const range = parseContentRange(response.headers.get("content-range"));
        if (range === undefined || range.start !== 0 || range.end !== 0 || parseLength(response.headers.get("content-length")) !== 1) {
          throw unusable(`media probe answered another range than requested (host ${host})`);
        }
        if (declaredBytes !== undefined && range.total !== declaredBytes) {
          throw unusable(`media length differs from the size the platform declared (host ${host})`);
        }
        const etag = strongEtag(response.headers.get("etag"));
        return { url: answered.url, totalBytes: range.total, ...(etag === undefined ? {} : { etag }) };
      } finally {
        response.destroy?.();
      }
    } catch (error) {
      throw this.failure(error, call, signal, url);
    } finally {
      call.finish();
    }
  }

  /**
   * Passes the body on chunk by chunk. The stall timer runs only while the relay waits for
   * the platform, not while the reader is busy. A body that ends short, breaks off, stalls or
   * runs longer than declared fails; the platform connection is dropped whenever the reader
   * stops early.
   */
  private async *bodyOf(response: OutboundResponse, expected: number, call: Call, close: () => void, signal: AbortSignal, host: string): AsyncGenerator<Uint8Array> {
    let received = 0;
    const iterator = response.body[Symbol.asyncIterator]();
    try {
      for (;;) {
        call.arm();
        let next: IteratorResult<Uint8Array>;
        try {
          next = await iterator.next();
        } catch (error) {
          throw this.failure(error, call, signal, undefined, host);
        } finally {
          call.disarm();
        }
        if (next.done === true) {
          break;
        }
        received += next.value.byteLength;
        if (received > expected) {
          throw unusable(`media sent more than it declared (host ${host})`);
        }
        yield next.value;
      }
      if (received !== expected) {
        throw unusable(`media ended after ${received} of ${expected} bytes (host ${host})`);
      }
    } finally {
      close();
    }
  }

  /** A request's cancellation and stall timer, joined with the caller's signal. */
  private call(signal: AbortSignal): Call {
    const controller = new AbortController();
    const joined = AbortSignal.any([signal, controller.signal]);
    let timer: unknown;
    const state = { stalled: false };
    const disarm = (): void => {
      if (timer !== undefined) {
        this.env.clearTimer(timer);
        timer = undefined;
      }
    };
    const arm = (): void => {
      disarm();
      timer = this.env.setTimer(() => {
        state.stalled = true;
        controller.abort();
      }, this.env.stallTimeoutMs);
    };
    return {
      state,
      arm,
      disarm,
      abort: () => controller.abort(),
      finish: disarm,
      walk: async (url, source, range) => {
        arm();
        try {
          return await walkTo(this.http, url, source, headersFor(source, range), joined);
        } finally {
          disarm();
        }
      },
    };
  }

  /** The error a failed request ends in: the caller's cancellation, a stall, a transport failure, or the error itself. */
  private failure(error: unknown, call: Call, signal: AbortSignal, url: URL | undefined, host = url?.hostname ?? ""): unknown {
    if (signal.aborted) {
      return signal.reason;
    }
    if (call.state.stalled) {
      return amberError("source_unreachable", `media received nothing for ${this.env.stallTimeoutMs} ms (host ${host})`);
    }
    if (error instanceof OutboundHttpError) {
      return amberError("source_unreachable", `${error.message} (host ${host})`);
    }
    return error;
  }
}

interface Call {
  readonly state: { stalled: boolean };
  arm(): void;
  disarm(): void;
  abort(): void;
  finish(): void;
  walk(url: URL, source: RelaySource, range: string): Promise<{ response: OutboundResponse; url: URL }>;
}

function headersFor(source: RelaySource, range: string): Record<string, string> {
  const headers = Object.fromEntries(Object.entries(source.headers ?? {}).filter(([name]) => !NEVER_SENT.has(name.toLowerCase())));
  return { ...headers, "Accept-Encoding": "identity", Range: range };
}

/** 206 always; 200 only for the whole file; a file gone or shorter than the range lapses the pin. */
function checkStatus(status: number, host: string, whole: boolean): void {
  if (GONE_STATUSES.has(status)) {
    throw gone(status, host);
  }
  if (status === 416) {
    throw lapsed(`media no longer has the requested range (host ${host})`);
  }
  if (status === 200 && !whole) {
    throw unusable(`media ignored the requested range (host ${host})`);
  }
  if (status !== 206 && status !== 200) {
    throw unusable(`media answered HTTP ${status} (host ${host})`, status);
  }
}

/** Bytes are passed on as they come, so they must be the file itself: no content coding, the relayed type. */
function checkEncoding(response: OutboundResponse, host: string): void {
  const coding = response.headers.get("content-encoding")?.trim().toLowerCase();
  if (coding !== undefined && coding !== "" && coding !== "identity") {
    throw unusable(`media answered with a content coding (host ${host})`);
  }
  const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== RELAYED_TYPE) {
    throw unusable(`media answered ${type ?? "without a type"} (host ${host})`);
  }
}

function parseLength(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/u.test(value.trim())) {
    return undefined;
  }
  const length = Number(value.trim());
  return Number.isSafeInteger(length) ? length : undefined;
}

/** The pinned address no longer serves the file: its signed link expired or the file is gone. */
function gone(status: number, host: string): AmberError {
  return new AmberError(appError("invalid_request", { code: "invalid_request.link_expired" }), `media answered HTTP ${status} (host ${host})`, {
    cause: { ...relayedMediaLapse(), ...upstreamHttpStatus(status) },
  });
}

/** The pinned file changed; this answer belongs to another file. */
function lapsed(message: string): AmberError {
  return new AmberError(appError("source_unreachable"), message, { cause: relayedMediaLapse() });
}

function unusable(message: string, status?: number): AmberError {
  return status === undefined ? amberError("source_unreachable", message) : new AmberError(appError("source_unreachable"), message, { cause: upstreamHttpStatus(status) });
}

/** No stream of the platform fits online play; a cache may still be made. */
export function onlineStreamUnavailable(): AmberError {
  return amberError("invalid_request", "no stream fits online play", { code: "invalid_request.online_stream_unavailable" });
}
