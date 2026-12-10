import { LoaderCircle, Play } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { streamSessionResponseSchema } from "../../shared/dto/media.ts";
import type { Platform } from "../../shared/enums.ts";
import { ApiError, type ApiClient } from "../api/client.ts";
import { useApi } from "../api/context.tsx";
import { Cover } from "../components/cover.tsx";
import { CAPABILITIES } from "./capabilities.ts";
import type { AdvanceResult, LoopCollectionChoice } from "./list-loop.ts";
import { LocalPlayer } from "./local-player.tsx";
import { usePlayerController, type PlayingRange } from "./player-controller.tsx";
import type { PlayerExtensions } from "./player-extensions.ts";
import { FailedPlayer } from "./player-panels.tsx";
import { readPlayerRatio, usePlayerFrameHeight } from "./player-ratio.ts";
import type { ChapterEntry } from "./seek-bar.tsx";
import type { SubtitleTrackModel } from "./subtitle-overlay.tsx";

/** New play sessions opened by themselves after a failure, before the failure is shown. */
export const STREAM_AUTO_RETRIES = 2;
/** How long the cover fades out over the first picture; matches the `duration-200` class. */
const COVER_FADE_MS = 200;
/**
 * The slot the frame's aspect ratio is remembered under: every play session gets a new id, but
 * they all carry the same video, so the frame keeps its shape from one visit to the next.
 */
export const STREAM_RATIO_ID = "stream";

/** Why the stream cannot play: decides the note and which action leads. */
type FailureKind = "expired" | "unavailable" | "other";

interface Failure {
  kind: FailureKind;
  /** The server's own explanation, shown when it says more than 「无法在此播放该视频」. */
  message?: string;
}

/** One play session: the same-origin address the `<video>` element loads and the id that names it. */
export interface StreamSession {
  url: string;
  playId: string;
}
type Session = StreamSession;

/**
 * The play session last opened on this page, kept by the page across the stream player coming
 * and going (the user switching to the cached copy and back). A player mounted with one plays it
 * at once instead of showing the cover again; a session that lapsed meanwhile fails on the
 * `<video>` element and is replaced like any other.
 */
export interface StreamSessionMemory {
  current: StreamSession | undefined;
}

const SESSION_ERROR_KINDS: Readonly<Record<string, FailureKind>> = {
  "invalid_request.link_expired": "expired",
  "invalid_request.online_stream_unavailable": "unavailable",
};

/** The play session's address as the player loads it: a path is resolved against the API's origin. */
export function streamUrlOf(url: string, client: Pick<ApiClient, "url">): string {
  return url.startsWith("/") ? client.url(url) : url;
}

/** How long a busy relay asked to wait, from the error's details; nothing when it did not say. */
function retryAfterOf(error: ApiError): number {
  const value = error.error.details?.["retryAfterMs"];
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * The online stream of a platform whose video the backend relays, in the `<video>` player.
 *
 * Nothing is requested until the user asks to play: the frame shows the cover with a play
 * button, and a stand-in driver lets the page's seeks (a subtitle time, a chapter) and plays
 * start the connection too, keeping the position for the player it loads. While the play
 * session is being opened the frame says it is connecting to the platform; once it is, the
 * local player takes the session's address and starts at the position asked for, playing, and
 * the cover fades out over the first picture.
 *
 * When the `<video>` element fails (the session lapsed, the link expired, the file changed) a
 * new session is opened by itself up to `STREAM_AUTO_RETRIES` times in a row and swapped in
 * like another quality of the same file, so time, pause state, speed, volume and a range being
 * played carry over; playback that moves on afterwards restores the budget. A relay that is busy
 * is waited for as it asks, within the same budget. Otherwise the frame turns into the failure
 * panel with 「重试」, caching (`onCache`) and the original page; `onFailure` lets the page fall
 * back to a cached copy. Switching away (another Content, the cached copy, the player hidden)
 * unmounts this, which aborts a request in flight and drops its late answer.
 *
 * `below` draws what goes under the player, told whether the stream is on screen.
 */
export function StreamPlayer(props: {
  contentId: string;
  platform: Platform;
  coverUrl?: string | undefined;
  coverVersion?: number | undefined;
  originalUrl?: string | undefined;
  onCache?: (() => void) | undefined;
  /** A new value forgets a failure, so 「在线」 in the toolbar shows the cover again. */
  onlineAttempt?: number | undefined;
  onActiveChange?: ((playing: boolean) => void) | undefined;
  onFailure?: (() => void) | undefined;
  below?: ((playing: boolean) => ReactNode) | undefined;
  chapters?: readonly ChapterEntry[] | undefined;
  onEndedAdvance?: (() => Promise<AdvanceResult>) | undefined;
  loopCollection?: LoopCollectionChoice | undefined;
  subtitles?: SubtitleTrackModel | undefined;
  extensions?: PlayerExtensions | undefined;
  ratioScope?: { userId: string; contentId: string } | undefined;
  memory?: StreamSessionMemory | undefined;
}) {
  const { t } = useTranslation();
  const client = useApi();
  const controller = usePlayerController();
  const { memory } = props;
  const { contentId, onFailure } = props;
  const platformName = t(`common.source.${props.platform}`);
  const [session, setSessionState] = useState<Session | undefined>(() => memory?.current);
  const setSession = useCallback(
    (next: Session | undefined) => {
      if (memory !== undefined) memory.current = next;
      setSessionState(next);
    },
    [memory],
  );
  const [connecting, setConnecting] = useState(false);
  const [failure, setFailure] = useState<Failure | undefined>(undefined);
  // Whether a picture of the stream has been on screen; the cover then fades out and goes.
  const [pictured, setPictured] = useState(false);
  const [coverGone, setCoverGone] = useState(false);
  // The session whose picture is on screen; a new session's element is black until its own arrives.
  const [loadedPlayId, setLoadedPlayId] = useState<string | undefined>(undefined);
  const sessionId = useRef<string | undefined>(undefined);
  useEffect(() => {
    sessionId.current = session?.playId;
  }, [session]);
  const [attempt, setAttempt] = useState(props.onlineAttempt);
  if (props.onlineAttempt !== attempt) {
    setAttempt(props.onlineAttempt);
    if (failure !== undefined) setFailure(undefined);
  }
  const wrapper = useRef<HTMLDivElement>(null);
  const [frame, setFrame] = useState<HTMLDivElement | null>(null);
  const request = useRef<AbortController | undefined>(undefined);
  const busyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const retries = useRef(0);
  const connectingNow = useRef(false);
  // The range 「播放一段」 asked for before the player existed; it is played once the player is.
  const pendingRange = useRef<PlayingRange | undefined>(undefined);
  // Keyboard focus was on the play button, so it moves on to the player.
  const focusPlayer = useRef(false);
  // Where the element stood when the current session's picture arrived; playing past it restores the retry budget.
  const baseline = useRef<number | undefined>(undefined);

  const fail = useCallback(
    (next: Failure) => {
      connectingNow.current = false;
      setConnecting(false);
      setSession(undefined);
      // The next attempt starts from the cover again.
      setPictured(false);
      setCoverGone(false);
      setFailure(next);
      onFailure?.();
    },
    [onFailure, setSession],
  );

  const connect = useCallback(
    (automatic: boolean) => {
      retries.current = automatic ? retries.current + 1 : 0;
      request.current?.abort();
      clearTimeout(busyTimer.current);
      const abort = new AbortController();
      request.current = abort;
      connectingNow.current = true;
      setConnecting(true);
      setFailure(undefined);
      const path = `/api/contents/${encodeURIComponent(contentId)}/stream-session`;
      client.post(path, streamSessionResponseSchema, { signal: abort.signal }).then(
        (answer) => {
          if (abort.signal.aborted) return;
          request.current = undefined;
          connectingNow.current = false;
          setConnecting(false);
          setSession({ url: streamUrlOf(answer.url, client), playId: answer.playId });
        },
        (error: unknown) => {
          if (abort.signal.aborted) return;
          request.current = undefined;
          const code = error instanceof ApiError ? error.error.code : undefined;
          if (error instanceof ApiError && code === "rate_limited.stream_busy" && retries.current < STREAM_AUTO_RETRIES) {
            // Still connecting while it waits for the relay to free a slot.
            busyTimer.current = setTimeout(() => connect(true), retryAfterOf(error));
            return;
          }
          const kind = (code === undefined ? undefined : SESSION_ERROR_KINDS[code]) ?? "other";
          const message = error instanceof ApiError && error.error.userMessage !== "" ? error.error.userMessage : undefined;
          fail({ kind, ...(kind === "unavailable" || code === "rate_limited.stream_busy" ? (message === undefined ? {} : { message }) : {}) });
        },
      );
    },
    [client, contentId, fail, setSession],
  );

  useEffect(
    () => () => {
      request.current?.abort();
      clearTimeout(busyTimer.current);
    },
    [],
  );

  /** The user asked to play (`play`) or to be somewhere (a seek): connect, once. */
  const start = useCallback(
    (play: boolean) => {
      // A seek replaces whatever range was asked for; a play right after it (「播放一段」) names the range.
      pendingRange.current = play ? controller.playingRange() : undefined;
      const active = document.activeElement;
      focusPlayer.current = active !== null && active !== document.body && (wrapper.current?.contains(active) ?? false);
      if (!connectingNow.current) connect(false);
    },
    [controller, connect],
  );

  const hasSession = session !== undefined;
  // Until there is a player, a stand-in takes the page's seeks and plays; a failure leaves none,
  // like the panel of a player that cannot play.
  useEffect(() => {
    if (hasSession || failure !== undefined) return undefined;
    return controller.attach({
      capabilities: CAPABILITIES.stream,
      standby: true,
      seek: () => start(false),
      play: () => start(true),
      pause: () => undefined,
    });
  }, [controller, hasSession, failure, start]);

  // Runs after the local player attached (children's effects run first): it already took the
  // waiting position, so only a range and the focus are left to hand over.
  useEffect(() => {
    if (!hasSession) return;
    const range = pendingRange.current;
    pendingRange.current = undefined;
    if (range !== undefined) controller.playRange(range.startMs, range.endMs);
    if (focusPlayer.current) {
      focusPlayer.current = false;
      wrapper.current?.querySelector<HTMLElement>("[data-testid='player-local']")?.focus({ preventScroll: true });
    }
  }, [controller, hasSession]);

  const { onActiveChange } = props;
  useEffect(() => onActiveChange?.(hasSession), [hasSession, onActiveChange]);

  // Media events do not bubble, but they pass the wrapper on their way down.
  useEffect(() => {
    const element = wrapper.current;
    if (element === null) return undefined;
    const onLoaded = (event: Event): void => {
      if (!(event.target instanceof HTMLMediaElement)) return;
      baseline.current = event.target.currentTime;
      setPictured(true);
      setLoadedPlayId(sessionId.current);
    };
    const onTime = (event: Event): void => {
      if (!(event.target instanceof HTMLMediaElement) || baseline.current === undefined) return;
      if (event.target.currentTime > baseline.current) {
        baseline.current = undefined;
        retries.current = 0;
      }
    };
    element.addEventListener("loadeddata", onLoaded, true);
    element.addEventListener("timeupdate", onTime, true);
    return () => {
      element.removeEventListener("loadeddata", onLoaded, true);
      element.removeEventListener("timeupdate", onTime, true);
    };
  }, []);

  useEffect(() => {
    if (!pictured || coverGone) return undefined;
    const timer = setTimeout(() => setCoverGone(true), COVER_FADE_MS);
    return () => clearTimeout(timer);
  }, [pictured, coverGone]);

  const onSourceError = useCallback(() => {
    baseline.current = undefined;
    if (connectingNow.current) return;
    if (retries.current < STREAM_AUTO_RETRIES) connect(true);
    else fail({ kind: "other" });
  }, [connect, fail]);

  const retry = useCallback(() => {
    focusPlayer.current = true;
    connect(false);
  }, [connect]);

  // The frame keeps the shape the stream had last time, so the player that follows does not jump.
  const { ratioScope } = props;
  const ratio = useMemo(
    () => (ratioScope === undefined ? undefined : readPlayerRatio({ ...ratioScope, assetId: STREAM_RATIO_ID })),
    // Read again whenever the frame comes back: the player may have learned the shape meanwhile.
    [ratioScope, hasSession, failure],
  );
  const frameHeight = usePlayerFrameHeight(frame, ratio, !hasSession);
  const frameStyle = frameHeight === undefined ? undefined : { height: frameHeight };

  if (failure !== undefined && !hasSession) {
    const note = failure.kind === "expired" ? t("contentView.player.noOnlinePlayer.linkMayExpire") : failure.message;
    return (
      <div ref={wrapper} data-testid="player-stream" data-state="failed">
        <div ref={setFrame}>
          <FailedPlayer
            testId="player-stream-failed"
            style={frameStyle}
            originalUrl={props.originalUrl}
            onCache={props.onCache}
            onRetry={retry}
            primary={failure.kind === "unavailable" ? "cache" : failure.kind === "other" ? "retry" : undefined}
            note={note}
          />
        </div>
        {props.below?.(false)}
      </div>
    );
  }

  const waiting = connecting || (hasSession && !pictured);
  const connectingText = t("contentView.player.stream.connecting", { platform: platformName });
  const state = hasSession ? (pictured ? "playing" : "loading") : connecting ? "connecting" : "idle";
  return (
    <div ref={wrapper} data-testid="player-stream" data-state={state}>
      <div className="relative">
        {session === undefined ? null : (
          <LocalPlayer
            src={session.url}
            activeSourceId={session.playId}
            ratioSourceId={STREAM_RATIO_ID}
            autoplay
            onSourceError={onSourceError}
            {...(props.chapters === undefined ? {} : { chapters: props.chapters })}
            {...(props.onEndedAdvance === undefined ? {} : { onEndedAdvance: props.onEndedAdvance })}
            loopCollection={props.loopCollection}
            subtitles={props.subtitles}
            extensions={props.extensions}
            ratioScope={props.ratioScope}
          />
        )}
        {coverGone ? null : (
          // One element from the first click to the first picture, so the cover never reloads
          // and keyboard focus stays on the button while connecting. Over the player it only
          // covers the black frame before the picture, then fades out.
          <div
            ref={setFrame}
            className={`overflow-hidden rounded-md bg-black ${hasSession ? "absolute inset-0 z-[5]" : "relative aspect-video w-full"} ${pictured ? "pointer-events-none opacity-0 transition-opacity duration-200 motion-reduce:transition-none" : ""}`}
            style={hasSession ? undefined : frameStyle}
            inert={hasSession}
          >
            <div className="absolute inset-0">
              <Cover url={props.coverUrl} contentId={props.coverVersion === undefined ? undefined : contentId} version={props.coverVersion} className="h-full w-full" />
            </div>
            <button
              type="button"
              className={`group absolute inset-0 flex items-center justify-center outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset ${waiting ? "cursor-default" : "cursor-pointer"}`}
              aria-label={t("contentView.player.play")}
              aria-disabled={waiting}
              onClick={() => {
                if (!waiting) start(true);
              }}
              data-testid="player-stream-idle"
            >
              {waiting ? null : (
                <span
                  aria-hidden="true"
                  className="flex size-14 items-center justify-center rounded-full bg-black/60 text-white transition-colors duration-150 group-hover:bg-black/75 motion-reduce:transition-none"
                >
                  <Play size={28} className="translate-x-0.5" />
                </span>
              )}
            </button>
            {waiting ? <ConnectingLayer text={connectingText} testId="player-stream-connecting" /> : null}
          </div>
        )}
        {/* A new session for a player that failed: the frozen picture stays, dimmed, until the new one's arrives. */}
        {session !== undefined && pictured && (connecting || loadedPlayId !== session.playId) ? <ConnectingLayer text={connectingText} testId="player-stream-reconnecting" /> : null}
      </div>
      {props.below?.(hasSession)}
    </div>
  );
}

/** The spinner and 「正在连接 …」 over the frame; it lets clicks through to what is under it. */
function ConnectingLayer(props: { text: string; testId: string }) {
  return (
    <div className="pointer-events-none absolute inset-0 z-[5] flex flex-col items-center justify-center gap-2 bg-black/55 text-white" data-testid={props.testId}>
      <LoaderCircle size={28} aria-hidden="true" className="animate-spin" />
      <span className="px-4 text-center text-sm" role="status">
        {props.text}
      </span>
    </div>
  );
}
