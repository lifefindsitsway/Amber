import type { PlatformContentRef, PlatformCredential } from "./platform-source.ts";

declare const relayedMediaBrand: unique symbol;

/**
 * Names one media file a relay pinned when it resolved it. Opaque: whoever holds it can only
 * hand it back to the relay that issued it; the platform address and the request headers it
 * stands for never leave the adapter.
 */
export interface RelayedMediaHandle {
  readonly [relayedMediaBrand]: true;
}

/** One resolved and probed media file, fixed for the life of a play session. */
export interface RelayedMedia {
  readonly handle: RelayedMediaHandle;
  /** The file's length, read from the probe; every later answer must state the same. */
  readonly totalBytes: number;
  /** Picture height of the chosen stream. */
  readonly height: number;
  /** The media type the player is told (always an MP4 the built-in player decodes). */
  readonly mimeType: string;
  /** The strong entity tag of the file, when the platform sends one. */
  readonly etag?: string;
}

/** An inclusive byte range within `RelayedMedia.totalBytes`. */
export interface RelayedRange {
  start: number;
  end: number;
}

/** The bytes of one range as they arrive from the platform. */
export interface RelayedBody {
  /**
   * Exactly the requested bytes. Fails (never ends early) when the platform stops sending,
   * stalls or sends more than it declared, so a short body is never taken for a complete one.
   */
  readonly body: AsyncIterable<Uint8Array>;
  /** Drops the platform connection at once; safe to call more than once. */
  close(): void;
}

/**
 * Relays a platform's video file to the built-in player: present exactly on adapters of
 * platforms whose capability row has `relayedStream`.
 *
 * `resolveRelayedStream` reads the platform once, picks the stream an online player may play
 * and probes its first byte. `openRelayedStream` fetches one range of that same file, never
 * another one: a file the platform no longer serves under the pinned address (403 / 404 / 410),
 * or whose length changed, fails with an error `isRelayedMediaLapse` recognizes, and the
 * caller must resolve again. Neither method sends the user's platform login with a media
 * request.
 */
export interface MediaRelay {
  resolveRelayedStream(ref: PlatformContentRef, auth: PlatformCredential | undefined, signal: AbortSignal): Promise<RelayedMedia>;
  openRelayedStream(handle: RelayedMediaHandle, range: RelayedRange | undefined, signal: AbortSignal): Promise<RelayedBody>;
}

/** The adapter as a relay, when it implements one. */
export function mediaRelayOf(adapter: object): MediaRelay | undefined {
  const candidate = adapter as Partial<MediaRelay>;
  return typeof candidate.resolveRelayedStream === "function" && typeof candidate.openRelayedStream === "function" ? (adapter as MediaRelay) : undefined;
}

/**
 * Carried as the `cause` of the AmberError a relay raises when its pinned file is gone or has
 * changed. Server-side only; it never becomes part of an AppError.
 */
export interface RelayedMediaLapse {
  readonly relayedMediaLapsed: true;
}

export function relayedMediaLapse(): RelayedMediaLapse {
  return { relayedMediaLapsed: true };
}

/** Whether the error says the pinned file cannot be read any more. */
export function isRelayedMediaLapse(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const cause: unknown = error.cause;
  return typeof cause === "object" && cause !== null && (cause as Partial<RelayedMediaLapse>).relayedMediaLapsed === true;
}
