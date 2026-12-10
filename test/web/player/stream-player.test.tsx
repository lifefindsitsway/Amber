import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlayerController, PlayerControllerProvider } from "../../../src/web/player/player-controller.tsx";
import { STREAM_AUTO_RETRIES, StreamPlayer, streamUrlOf } from "../../../src/web/player/stream-player.tsx";
import { renderApp } from "../../fixtures/web/render.tsx";

vi.mock("../../../src/web/player/player-settings.ts", () => ({
  END_BEHAVIORS: ["pause", "loop_one", "loop_list"],
  usePlayerSettings: () => ({ endBehavior: "pause", setEndBehavior: () => undefined, autoplay: false, setAutoplay: () => undefined }),
}));

const CONTENT = "01J0000000000000000000DY01";
const SESSION_PATH = `/api/contents/${CONTENT}/stream-session`;

/** One `stream-session` call: answered by the test when it chooses, and aborted with its signal. */
interface PendingCall {
  signal: AbortSignal | undefined;
  answer(status: number, body: unknown): void;
}

let calls: PendingCall[] = [];

function sessionBody(playId: string) {
  return { url: `/api/contents/${CONTENT}/stream?play=${playId}`, playId, height: 1080, totalBytes: 1_000_000 };
}

function errorBody(code: string, details?: Record<string, unknown>) {
  return { error: { class: code.split(".")[0], code, retryDisposition: "never", userMessage: code === "invalid_request.online_stream_unavailable" ? "这个视频暂时无法在线播放，可以缓存后播放" : "", ...(details === undefined ? {} : { details }) } };
}

beforeEach(() => {
  calls = [];
  vi.stubGlobal("fetch", (input: string, init: RequestInit = {}) => {
    const path = String(input);
    if (path !== SESSION_PATH || init.method !== "POST") {
      return Promise.resolve(new Response(JSON.stringify(errorBody("not_found")), { status: 404 }));
    }
    return new Promise<Response>((resolve, reject) => {
      const signal = init.signal ?? undefined;
      signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      calls.push({ signal, answer: (status, body) => resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })) });
    });
  });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
    fireEvent.play(this);
    return Promise.resolve();
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (this: HTMLMediaElement) {
    fireEvent.pause(this);
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function show(props: Partial<Parameters<typeof StreamPlayer>[0]> = {}, controller = new PlayerController()) {
  const extra: { set?: (next: Partial<Parameters<typeof StreamPlayer>[0]>) => void } = {};
  function Harness() {
    const [more, setMore] = useState<Partial<Parameters<typeof StreamPlayer>[0]>>({});
    extra.set = setMore;
    return (
      <PlayerControllerProvider controller={controller}>
        <StreamPlayer contentId={CONTENT} platform="douyin" originalUrl="https://www.douyin.com/video/7300000000000000001" {...props} {...more} />
      </PlayerControllerProvider>
    );
  }
  const result = renderApp(<Harness />);
  return { ...result, controller, rerenderWith: (next: Partial<Parameters<typeof StreamPlayer>[0]>) => act(() => extra.set?.(next)) };
}

async function answer(index: number, status: number, body: unknown): Promise<void> {
  await waitFor(() => expect(calls.length).toBeGreaterThan(index));
  await act(async () => {
    calls[index]?.answer(status, body);
    await Promise.resolve();
  });
}

function video(): HTMLVideoElement {
  return screen.getByTestId("player-local").querySelector("video") as HTMLVideoElement;
}

describe("StreamPlayer", () => {
  it("resolves a path against the API origin and keeps a full address as it is", () => {
    const client = { url: (path: string) => `http://127.0.0.1:4100${path}` };
    expect(streamUrlOf("/api/contents/c1/stream?play=p", client)).toBe("http://127.0.0.1:4100/api/contents/c1/stream?play=p");
    expect(streamUrlOf("http://127.0.0.1:4100/x", client)).toBe("http://127.0.0.1:4100/x");
  });

  it("shows the cover and a play button and asks for nothing until the user plays", async () => {
    const onActiveChange = vi.fn();
    const controller = new PlayerController();
    controller.offerResume(90_000);
    show({ onActiveChange, coverUrl: "https://example.com/cover.jpg" }, controller);
    const play = screen.getByTestId("player-stream-idle");
    expect(play.getAttribute("aria-label")).toBe("播放");
    expect(screen.getByTestId("player-stream").dataset["state"]).toBe("idle");
    expect(screen.getByTestId("cover")).toBeTruthy();
    // The stand-in offers what the player will: seeking and 「播放一段」.
    expect(controller.capabilities.seekMode).toBe("direct");
    expect(controller.rangePlayback).toBe("play");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(calls).toHaveLength(0);
    expect(controller.resumeNotice).toBeUndefined();
    expect(onActiveChange.mock.calls.map(([playing]) => playing)).toEqual([false]);
  });

  it("connects on play, says so in the frame, then plays the session in the local player from the remembered position", async () => {
    const onActiveChange = vi.fn();
    const controller = new PlayerController();
    controller.offerResume(90_000);
    show({ onActiveChange }, controller);
    fireEvent.click(screen.getByTestId("player-stream-idle"));
    const connecting = await screen.findByTestId("player-stream-connecting");
    expect(within(connecting).getByRole("status").textContent).toBe("正在连接抖音…");
    expect(screen.getByTestId("player-stream").dataset["state"]).toBe("connecting");
    // A second press while connecting opens no second session.
    fireEvent.click(screen.getByTestId("player-stream-idle"));
    await answer(0, 200, sessionBody("01J00000000000000000PLAY01"));
    expect(calls).toHaveLength(1);
    const element = video();
    expect(element.getAttribute("src")).toBe(`/api/contents/${CONTENT}/stream?play=01J00000000000000000PLAY01`);
    expect(element.autoplay).toBe(true);
    expect(element.currentTime).toBe(90);
    expect(controller.resumeNotice).toBe(90_000);
    // The cover stays over the black frame until the first picture.
    expect(screen.getByTestId("player-stream").dataset["state"]).toBe("loading");
    fireEvent.loadedData(element);
    expect(screen.getByTestId("player-stream").dataset["state"]).toBe("playing");
    await waitFor(() => expect(screen.queryByTestId("player-stream-idle")).toBeNull());
    expect(onActiveChange.mock.calls.map(([playing]) => playing)).toEqual([false, true]);
  });

  it("connects on a seek from the page and lands where it asked", async () => {
    const controller = new PlayerController();
    controller.offerResume(90_000);
    show({}, controller);
    act(() => controller.seek(75_000));
    await answer(0, 200, sessionBody("01J00000000000000000PLAY01"));
    expect(video().currentTime).toBe(75);
    // The user's place wins over the remembered one.
    expect(controller.resumeNotice).toBeUndefined();
  });

  it("plays a range asked for before the player existed, pausing at its end", async () => {
    const controller = new PlayerController();
    show({}, controller);
    act(() => {
      controller.playRange(20_000, 25_000);
    });
    await answer(0, 200, sessionBody("01J00000000000000000PLAY01"));
    expect(video().currentTime).toBe(20);
    expect(controller.playingRange()).toMatchObject({ startMs: 20_000, endMs: 25_000 });
  });

  it("keeps a carried position for the stream until it plays, without connecting", async () => {
    const controller = new PlayerController();
    controller.request(310_000, "carry");
    show({}, controller);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(calls).toHaveLength(0);
    fireEvent.click(screen.getByTestId("player-stream-idle"));
    await answer(0, 200, sessionBody("01J00000000000000000PLAY01"));
    expect(video().currentTime).toBe(310);
  });

  it("plays on the page's last session at the carried position when it comes back, without the cover's play button or a new session", async () => {
    const memory = { current: undefined as { url: string; playId: string } | undefined };
    const first = show({ memory });
    fireEvent.click(screen.getByTestId("player-stream-idle"));
    await answer(0, 200, sessionBody("01J00000000000000000PLAY01"));
    expect(memory.current?.playId).toBe("01J00000000000000000PLAY01");
    first.unmount();
    // The page played its cached copy meanwhile; its time is carried back to the stream.
    const controller = new PlayerController();
    controller.request(125_000, "carry");
    show({ memory }, controller);
    // Straight to loading: the cover only covers the black frame until the picture arrives.
    expect(screen.getByTestId("player-stream").dataset["state"]).toBe("loading");
    const element = video();
    expect(element.getAttribute("src")).toBe(`/api/contents/${CONTENT}/stream?play=01J00000000000000000PLAY01`);
    expect(element.autoplay).toBe(true);
    expect(element.currentTime).toBe(125);
    expect(calls).toHaveLength(1);
    // A session that lapsed meanwhile is replaced like any failed one.
    fireEvent.error(element);
    await answer(1, 200, sessionBody("01J00000000000000000PLAY02"));
    expect(memory.current?.playId).toBe("01J00000000000000000PLAY02");
  });

  it("explains an expired link and keeps 「重试」, caching and the original page", async () => {
    const onCache = vi.fn();
    const onFailure = vi.fn();
    show({ onCache, onFailure, platform: "xiaohongshu" });
    fireEvent.click(screen.getByTestId("player-stream-idle"));
    await answer(0, 400, errorBody("invalid_request.link_expired"));
    const panel = await screen.findByTestId("player-stream-failed");
    expect(within(panel).getByText("无法在此播放该视频")).toBeTruthy();
    expect(within(panel).getByTestId("player-failed-note").textContent).toBe("来源链接里的访问参数会过期，打不开时请在平台里重新分享");
    expect(within(panel).getByRole("link", { name: "在原平台打开" }).getAttribute("href")).toBe("https://www.douyin.com/video/7300000000000000001");
    fireEvent.click(within(panel).getByTestId("player-cache"));
    expect(onCache).toHaveBeenCalledTimes(1);
    expect(onFailure).toHaveBeenCalledTimes(1);
    // A failure is not retried by itself.
    expect(calls).toHaveLength(1);
    fireEvent.click(within(panel).getByTestId("player-stream-retry"));
    await answer(1, 200, sessionBody("01J00000000000000000PLAY01"));
    expect(screen.getByTestId("player-local")).toBeTruthy();
  });

  it("leads with caching when the platform offers no stream that plays online", async () => {
    show({ onCache: () => undefined });
    fireEvent.click(screen.getByTestId("player-stream-idle"));
    await answer(0, 400, errorBody("invalid_request.online_stream_unavailable"));
    const panel = await screen.findByTestId("player-stream-failed");
    expect(within(panel).getByTestId("player-failed-note").textContent).toBe("这个视频暂时无法在线播放，可以缓存后播放");
    expect(within(panel).getByTestId("player-cache").className).toContain("bg-accent-glow");
    expect(within(panel).getByTestId("player-stream-retry").className).not.toContain("bg-accent-glow");
  });

  it("waits for a busy relay as it asks, within the retry budget", async () => {
    show();
    fireEvent.click(screen.getByTestId("player-stream-idle"));
    await answer(0, 429, errorBody("rate_limited.stream_busy", { retryAfterMs: 30 }));
    // Still connecting while it waits; nothing is asked again before the wait is over.
    expect(screen.getByTestId("player-stream-connecting")).toBeTruthy();
    expect(calls).toHaveLength(1);
    await answer(1, 429, errorBody("rate_limited.stream_busy", { retryAfterMs: 1 }));
    await answer(2, 429, errorBody("rate_limited.stream_busy", { retryAfterMs: 1 }));
    expect(await screen.findByTestId("player-stream-failed")).toBeTruthy();
    expect(calls).toHaveLength(1 + STREAM_AUTO_RETRIES);
  });

  it("opens a new session when the video fails, keeping its place and play state, and gives up after the automatic retries", async () => {
    const controller = new PlayerController();
    show({}, controller);
    fireEvent.click(screen.getByTestId("player-stream-idle"));
    await answer(0, 200, sessionBody("01J00000000000000000PLAY01"));
    const first = video();
    fireEvent.loadedData(first);
    first.currentTime = 42;
    fireEvent.timeUpdate(first);
    fireEvent.play(first);
    fireEvent.error(first);
    expect(await screen.findByTestId("player-stream-reconnecting")).toBeTruthy();
    await answer(1, 200, sessionBody("01J00000000000000000PLAY02"));
    const second = video();
    expect(second).not.toBe(first);
    expect(second.getAttribute("src")).toContain("play=01J00000000000000000PLAY02");
    // Like another quality: the new file starts where the failed one was, and plays on.
    const play = vi.mocked(HTMLMediaElement.prototype.play);
    play.mockClear();
    fireEvent.loadedMetadata(second);
    expect(second.currentTime).toBe(42);
    expect(play).toHaveBeenCalled();
    fireEvent.loadedData(second);
    expect(screen.queryByTestId("player-stream-reconnecting")).toBeNull();

    // Failing again before it plays on uses up the budget.
    fireEvent.error(second);
    await answer(2, 200, sessionBody("01J00000000000000000PLAY03"));
    fireEvent.error(video());
    expect(await screen.findByTestId("player-stream-failed")).toBeTruthy();
    expect(calls).toHaveLength(1 + STREAM_AUTO_RETRIES);
    // The failed player's time waits for the next one.
    fireEvent.click(screen.getByTestId("player-stream-retry"));
    await answer(3, 200, sessionBody("01J00000000000000000PLAY04"));
    expect(video().currentTime).toBe(42);
  });

  it("restores the retry budget once a new session plays on", async () => {
    show();
    fireEvent.click(screen.getByTestId("player-stream-idle"));
    await answer(0, 200, sessionBody("01J00000000000000000PLAY01"));
    for (let round = 1; round <= STREAM_AUTO_RETRIES + 1; round += 1) {
      const element = video();
      fireEvent.loadedData(element);
      element.currentTime += 5;
      fireEvent.timeUpdate(element);
      fireEvent.error(element);
      await answer(round, 200, sessionBody(`01J00000000000000000PLAY0${round + 1}`));
    }
    expect(screen.queryByTestId("player-stream-failed")).toBeNull();
    expect(screen.getByTestId("player-local")).toBeTruthy();
  });

  it("aborts the request and drops its answer when it goes away", async () => {
    const { unmount } = show();
    fireEvent.click(screen.getByTestId("player-stream-idle"));
    await waitFor(() => expect(calls).toHaveLength(1));
    unmount();
    expect(calls[0]?.signal?.aborted).toBe(true);
  });

  it("forgets a failure when 「在线」 is chosen again", async () => {
    const { rerenderWith } = show({ onlineAttempt: 0 });
    fireEvent.click(screen.getByTestId("player-stream-idle"));
    await answer(0, 500, errorBody("internal"));
    expect(await screen.findByTestId("player-stream-failed")).toBeTruthy();
    rerenderWith({ onlineAttempt: 1 });
    expect(screen.getByTestId("player-stream-idle")).toBeTruthy();
    expect(calls).toHaveLength(1);
  });

  it("draws what goes below for the state of the same render", async () => {
    const below = (playing: boolean) => <p data-testid="below">{playing ? "stream" : "none"}</p>;
    show({ below });
    expect(screen.getByTestId("below").textContent).toBe("none");
    fireEvent.click(screen.getByTestId("player-stream-idle"));
    await answer(0, 200, sessionBody("01J00000000000000000PLAY01"));
    expect(screen.getByTestId("below").textContent).toBe("stream");
  });
});
