import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLAYER_CONTROLS_IDLE_MS, PLAYER_PORTRAIT_MAX_VIEWPORT_RATIO, PLAYER_SEEK_TOLERANCE_MS, PLAYER_SKIP_SECONDS, PLAYER_VOLUME_STEP } from "../../../src/shared/defaults.ts";
import type { AdvanceResult } from "../../../src/web/player/list-loop.ts";
import { LocalPlayer } from "../../../src/web/player/local-player.tsx";
import { PlayerController, PlayerControllerProvider } from "../../../src/web/player/player-controller.tsx";
import type { EndBehavior, PlayerSettings } from "../../../src/web/player/player-settings.ts";

const settings = vi.hoisted(() => ({ endBehavior: "pause" as EndBehavior, autoplay: false }));

vi.mock("../../../src/web/player/player-settings.ts", () => ({
  END_BEHAVIORS: ["pause", "loop_one", "loop_list"],
  usePlayerSettings: (): PlayerSettings => ({ ...settings, setEndBehavior: () => undefined, setAutoplay: () => undefined }),
}));

// Stand-ins for the menus: a trigger that opens / closes and picks a rate, recording where the popup would go.
const menus = vi.hoisted(() => ({ containers: [] as Array<HTMLElement | null> }));
vi.mock("../../../src/web/player/player-menus.tsx", () => ({
  PLAYBACK_RATES: [2, 1.5, 1.25, 1, 0.75, 0.5],
  PlaybackRateMenu: (props: { rate: number; onRate: (rate: number) => void; container: HTMLElement | null; onOpenChange?: (open: boolean) => void }) => {
    menus.containers.push(props.container);
    return (
      <>
        <button type="button" data-testid="rate-menu" onClick={() => props.onRate(1.5)}>
          {`${props.rate}×`}
        </button>
        <button type="button" data-testid="rate-menu-open" onClick={() => props.onOpenChange?.(true)} />
        <button type="button" data-testid="rate-menu-close" onClick={() => props.onOpenChange?.(false)} />
      </>
    );
  },
  PlayerSettingsMenu: (props: { container: HTMLElement | null }) => {
    menus.containers.push(props.container);
    return <button type="button" data-testid="settings-menu" />;
  },
  QualityMenu: (props: {
    sources: ReadonlyArray<{ assetId: string; label: string }>;
    activeId: string | undefined;
    onSelect: (assetId: string) => void;
    container: HTMLElement | null;
    onOpenChange?: (open: boolean) => void;
  }) => {
    menus.containers.push(props.container);
    return (
      <>
        <span data-testid="quality-active">{props.sources.find((source) => source.assetId === props.activeId)?.label}</span>
        {props.sources.map((source) => (
          <button key={source.assetId} type="button" data-testid={`quality-item-${source.assetId}`} onClick={() => props.onSelect(source.assetId)}>
            {source.label}
          </button>
        ))}
        <button type="button" data-testid="quality-menu-open" onClick={() => props.onOpenChange?.(true)} />
      </>
    );
  },
}));

function show(props: Parameters<typeof LocalPlayer>[0] = { src: "/fixture.mp4" }, controller = new PlayerController()) {
  const result = render(
    <PlayerControllerProvider controller={controller}>
      <LocalPlayer {...props} />
    </PlayerControllerProvider>,
  );
  const root = screen.getByTestId("player-local");
  const video = root.querySelector("video") as HTMLVideoElement;
  return { ...result, controller, root, video };
}

/** The clock as the user reads it: the editable current time, then the total. */
function clockText(): string {
  const input = screen.getByTestId("player-clock-input") as HTMLInputElement;
  return `${input.value}${screen.getByTestId("player-clock-total").textContent ?? ""}`;
}

/** Makes the video's play() / pause() flip `paused` and fire the media events, as a browser would. */
function playable(video: HTMLVideoElement) {
  let paused = true;
  Object.defineProperty(video, "paused", { configurable: true, get: () => paused });
  const play = vi.spyOn(video, "play").mockImplementation(() => {
    paused = false;
    fireEvent.play(video);
    return Promise.resolve();
  });
  const pause = vi.spyOn(video, "pause").mockImplementation(() => {
    paused = true;
    fireEvent.pause(video);
  });
  return { play, pause };
}

/** A fake Fullscreen API: requesting makes the element the document's fullscreen element. */
function fakeFullscreen() {
  let current: Element | null = null;
  const change = (next: Element | null): void => {
    current = next;
    act(() => {
      document.dispatchEvent(new Event("fullscreenchange"));
    });
  };
  Object.defineProperty(document, "fullscreenElement", { configurable: true, get: () => current });
  const request = vi.fn(function (this: Element) {
    change(this);
    return Promise.resolve();
  });
  const exit = vi.fn(() => {
    change(null);
    return Promise.resolve();
  });
  Object.defineProperty(HTMLElement.prototype, "requestFullscreen", { configurable: true, value: request });
  Object.defineProperty(document, "exitFullscreen", { configurable: true, value: exit });
  return { request, exit };
}

beforeEach(() => {
  localStorage.clear();
  settings.endBehavior = "pause";
  settings.autoplay = false;
  menus.containers.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
  Reflect.deleteProperty(document, "fullscreenElement");
  Reflect.deleteProperty(document, "exitFullscreen");
  Reflect.deleteProperty(HTMLElement.prototype, "requestFullscreen");
});

describe("LocalPlayer", () => {
  it("has no subtitle menu, overlay or editor without subtitles", () => {
    const { root } = show();
    expect(root.querySelector("[data-subtitle-control]")).toBeNull();
    expect(screen.queryByTestId("subtitle-overlay")).toBeNull();
    expect(screen.queryByTestId("subtitle-editor")).toBeNull();
    expect([...root.querySelectorAll("[data-control]")].map((element) => element.getAttribute("data-control"))).toEqual(["play", "clock", "rate", "volume", "settings", "fullscreen"]);
  });

  it("seeks directly and skips with the arrow keys only while focused", () => {
    const { controller, root, video } = show();
    act(() => controller.seek(42_300));
    expect(Math.abs(video.currentTime * 1000 - 42_300)).toBeLessThanOrEqual(PLAYER_SEEK_TOLERANCE_MS);
    fireEvent.keyDown(root, { key: "ArrowRight" });
    expect(Math.round(video.currentTime)).toBe(42 + PLAYER_SKIP_SECONDS);
    fireEvent.keyDown(root, { key: "ArrowLeft" });
    expect(Math.round(video.currentTime)).toBe(42);
    expect(controller.capabilities.timeTracking).toBe("supported");
  });

  it("lands a seek within the tolerance of its target", () => {
    const { controller, video } = show({ src: "asset://localhost/fixture.mp4" });
    for (const ms of [0, 1_234, 3_599_999]) {
      act(() => controller.seek(ms));
      expect(Math.abs(video.currentTime * 1000 - ms)).toBeLessThanOrEqual(PLAYER_SEEK_TOLERANCE_MS);
    }
  });

  it("has a seek bar showing current and total time; dragging seeks and is not overwritten by playback", () => {
    const { video } = show();
    const bar = screen.getByTestId("player-seek") as HTMLInputElement;
    // Until the duration is known there is nothing to seek in.
    expect(bar.disabled).toBe(true);
    expect(clockText()).toBe("0:00 / --:--");
    Object.defineProperty(video, "duration", { configurable: true, value: 3_725 });
    fireEvent.loadedMetadata(video);
    expect(bar.disabled).toBe(false);
    expect(bar.max).toBe("3725000");
    expect(clockText()).toBe("0:00 / 1:02:05");

    fireEvent.change(bar, { target: { value: "600000" } });
    expect(video.currentTime).toBe(600);
    // A late time update from before the drag does not pull the bar back while it is held.
    video.currentTime = 5;
    fireEvent.timeUpdate(video);
    expect(bar.value).toBe("600000");
    expect(clockText()).toBe("10:00 / 1:02:05");
    fireEvent.pointerUp(bar);
    expect(bar.value).toBe("5000");
  });

  it("lays the controls over the picture: seek bar, then play · time · speed on the left and volume · settings · fullscreen on the right", () => {
    const { root } = show();
    const controls = within(root).getByTestId("player-controls");
    expect(within(root).getByTestId("player-overlay").contains(controls)).toBe(true);
    const order = [...controls.querySelectorAll<HTMLElement>("[data-control]")].map((element) => element.dataset["control"]);
    expect(order).toEqual(["play", "clock", "rate", "volume", "settings", "fullscreen"]);
    // The seek bar spans the row above the buttons.
    const seek = within(controls).getByTestId("player-seek");
    const play = controls.querySelector("[data-control='play']") as HTMLElement;
    expect(seek.compareDocumentPosition(play) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // No ±10 s buttons and no autoplay checkbox any more; the menus pop up inside the player.
    expect(within(root).queryByRole("checkbox")).toBeNull();
    expect(within(root).queryByRole("button", { name: `后退 ${PLAYER_SKIP_SECONDS} 秒` })).toBeNull();
    expect(menus.containers.at(-1)).toBe(root);
  });

  it("covers the empty picture of an audio-only file, keeps its controls and offers no fullscreen", () => {
    const { request } = fakeFullscreen();
    const controller = new PlayerController();
    const { rerender, root, video } = show({ src: "/fixture.mp3", audioOnly: true }, controller);
    expect(screen.getByTestId("player-audio-only").textContent).toBe("仅音频，没有画面");
    // No picture, nothing to cover.
    expect(screen.queryByTestId("player-picture-cover")).toBeNull();
    act(() => controller.seek(5_000));
    expect(Math.round(video.currentTime)).toBe(5);
    expect(screen.getByTestId("player-seek")).toBeTruthy();
    expect(screen.queryByTestId("player-fullscreen")).toBeNull();
    fireEvent.keyDown(root, { key: "f" });
    fireEvent.doubleClick(video);
    expect(request).not.toHaveBeenCalled();
    // Nothing to look at, so the controls never hide while it plays.
    vi.useFakeTimers();
    fireEvent.play(video);
    fireEvent.pointerMove(root);
    act(() => vi.advanceTimersByTime(PLAYER_CONTROLS_IDLE_MS));
    expect(root.dataset["controls"]).toBe("shown");
    rerender(
      <PlayerControllerProvider controller={controller}>
        <LocalPlayer src="/fixture.mp4" />
      </PlayerControllerProvider>,
    );
    expect(screen.queryByTestId("player-audio-only")).toBeNull();
    expect(screen.getByTestId("player-fullscreen")).toBeTruthy();
  });

  it("plays and pauses on a click anywhere on the picture, the audio-only cover included, but not on the controls", () => {
    const { root, video } = show({ src: "/fixture.mp3", audioOnly: true });
    const { play, pause } = playable(video);
    // The cover lets clicks through to the video underneath.
    expect(screen.getByTestId("player-audio-only").className).toContain("pointer-events-none");
    fireEvent.click(video);
    expect(play).toHaveBeenCalledTimes(1);
    fireEvent.click(video);
    expect(pause).toHaveBeenCalledTimes(1);
    fireEvent.click(within(root).getByTestId("player-controls"));
    fireEvent.doubleClick(within(root).getByTestId("player-clock"));
    expect(play).toHaveBeenCalledTimes(1);
    expect(pause).toHaveBeenCalledTimes(1);
    // The play button names what it will do.
    fireEvent.click(screen.getByRole("button", { name: "播放" }));
    expect(play).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: "暂停" })).toBeTruthy();
  });

  it("jumps to a time typed into the clock, keeping the player's keys and clicks out of the field", () => {
    const { root, video } = show();
    const { play } = playable(video);
    Object.defineProperty(video, "duration", { configurable: true, value: 3_725 });
    fireEvent.loadedMetadata(video);
    const input = screen.getByRole("textbox", { name: "跳转到时间" }) as HTMLInputElement;
    expect(within(screen.getByTestId("player-clock")).getByTestId("player-clock-input")).toBe(input);

    // Clicking into the field is not a click on the picture.
    fireEvent.click(input);
    fireEvent.doubleClick(input);
    act(() => input.focus());
    // Space, arrows and F type into the field instead of driving the player.
    fireEvent.keyDown(input, { key: " " });
    fireEvent.keyDown(input, { key: "ArrowRight" });
    expect(play).not.toHaveBeenCalled();
    expect(video.currentTime).toBe(0);

    fireEvent.change(input, { target: { value: "1:02:00" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(video.currentTime).toBe(3_720);
    expect(document.activeElement).toBe(root);
    // Back on the player, its keys work again.
    fireEvent.keyDown(root, { key: " " });
    expect(play).toHaveBeenCalledTimes(1);

    act(() => input.focus());
    fireEvent.change(input, { target: { value: "5" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(video.currentTime).toBe(3_720);
    expect(document.activeElement).toBe(root);
  });

  it("stays paused when the source refuses to play", async () => {
    const { video } = show({ src: "/missing.mp4" });
    Object.defineProperty(video, "paused", { configurable: true, get: () => true });
    const play = vi.spyOn(video, "play").mockRejectedValue(new DOMException("unsupported", "NotSupportedError"));
    fireEvent.click(video);
    await act(async () => {
      await Promise.resolve();
    });
    expect(play).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "播放" })).toBeTruthy();
  });

  it("restores the stored volume and mute, and keeps changes from the button, the slider and ↑ / ↓", () => {
    localStorage.setItem("amber.player.volume", "0.4");
    localStorage.setItem("amber.player.muted", "1");
    const { root, video, unmount } = show();
    expect(video.volume).toBe(0.4);
    expect(video.muted).toBe(true);
    expect(screen.getByTestId("player-volume-percent").textContent).toBe("0");
    fireEvent.click(screen.getByRole("button", { name: "取消静音" }));
    expect(video.muted).toBe(false);
    expect(localStorage.getItem("amber.player.muted")).toBe("0");
    expect(screen.getByTestId("player-volume-percent").textContent).toBe("40");

    fireEvent.keyDown(root, { key: "ArrowUp" });
    expect(video.volume).toBeCloseTo(0.4 + PLAYER_VOLUME_STEP);
    fireEvent.keyDown(root, { key: "ArrowDown" });
    fireEvent.keyDown(root, { key: "ArrowDown" });
    expect(video.volume).toBeCloseTo(0.4 - PLAYER_VOLUME_STEP);
    expect(Number(localStorage.getItem("amber.player.volume"))).toBeCloseTo(0.4 - PLAYER_VOLUME_STEP);
    // The level never leaves 0–1.
    for (let index = 0; index < 20; index += 1) fireEvent.keyDown(root, { key: "ArrowUp" });
    expect(video.volume).toBe(1);

    fireEvent.change(screen.getByTestId("player-volume-range"), { target: { value: "25" } });
    expect(video.volume).toBe(0.25);
    fireEvent.click(screen.getByRole("button", { name: "静音" }));
    expect(video.muted).toBe(true);
    unmount();

    const again = show();
    expect(again.video.volume).toBe(0.25);
    expect(again.video.muted).toBe(true);
  });

  it("sets the playback rate from the speed menu", () => {
    const { video } = show();
    fireEvent.click(screen.getByTestId("rate-menu"));
    expect(video.playbackRate).toBe(1.5);
    expect(video.defaultPlaybackRate).toBe(1.5);
    expect(screen.getByTestId("rate-menu").textContent).toBe("1.5×");
  });

  it("enters and leaves fullscreen on the player itself with F, the button and a double click on the picture", () => {
    const { request, exit } = fakeFullscreen();
    const { root, video } = show();
    fireEvent.keyDown(root, { key: "f" });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.contexts[0]).toBe(root);
    expect(screen.getByRole("button", { name: "退出全屏" })).toBeTruthy();
    fireEvent.keyDown(root, { key: "F" });
    expect(exit).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "全屏" })).toBeTruthy();

    fireEvent.click(screen.getByTestId("player-fullscreen"));
    expect(request).toHaveBeenCalledTimes(2);
    // Escape leaves fullscreen even where the host does not do it itself.
    fireEvent.keyDown(root, { key: "Escape" });
    expect(exit).toHaveBeenCalledTimes(2);

    fireEvent.doubleClick(video);
    expect(request).toHaveBeenCalledTimes(3);
    // Another element going fullscreen is not this player's fullscreen.
    act(() => {
      Object.defineProperty(document, "fullscreenElement", { configurable: true, get: () => document.body });
      document.dispatchEvent(new Event("fullscreenchange"));
    });
    expect(screen.getByRole("button", { name: "全屏" })).toBeTruthy();
  });

  it("ignores keys with Ctrl, Meta or Alt and keys meant for form controls", () => {
    const { request } = fakeFullscreen();
    const { root, video } = show();
    const { play } = playable(video);
    video.currentTime = 30;
    fireEvent.keyDown(root, { key: "ArrowRight", ctrlKey: true });
    fireEvent.keyDown(root, { key: "ArrowLeft", metaKey: true });
    fireEvent.keyDown(root, { key: " ", altKey: true });
    fireEvent.keyDown(root, { key: "f", ctrlKey: true });
    fireEvent.keyDown(root, { key: "ArrowUp", altKey: true });
    expect(video.currentTime).toBe(30);
    expect(play).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(video.volume).toBe(1);
    // The volume slider is an input: its arrows move the slider, not the player.
    fireEvent.keyDown(screen.getByTestId("player-volume-range"), { key: "ArrowLeft" });
    expect(video.currentTime).toBe(30);
  });

  it("hides the controls while playing after the pointer rests or leaves, leaving a progress line", () => {
    vi.useFakeTimers();
    const { root, video } = show();
    playable(video);
    expect(root.dataset["controls"]).toBe("shown");
    fireEvent.play(video);
    // Playing without the pointer over the picture: hidden at once.
    expect(root.dataset["controls"]).toBe("hidden");
    expect(within(root).getByTestId("player-progress-line")).toBeTruthy();
    // Whatever the controls do, a faint cover stays over the picture without taking the pointer,
    // so the video is never left alone on screen (see the cover in the component).
    const cover = within(root).getByTestId("player-picture-cover");
    expect(cover.className).toContain("bg-black/[0.01]");
    expect(cover.className).toContain("pointer-events-none");
    expect(cover.className).toContain("inset-0");
    expect(cover.previousElementSibling).toBe(video);
    fireEvent.pointerMove(root);
    expect(root.dataset["controls"]).toBe("shown");
    expect(within(root).getByTestId("player-picture-cover")).toBe(cover);
    expect(within(root).queryByTestId("player-progress-line")).toBeNull();
    act(() => vi.advanceTimersByTime(PLAYER_CONTROLS_IDLE_MS - 1));
    expect(root.dataset["controls"]).toBe("shown");
    act(() => vi.advanceTimersByTime(1));
    expect(root.dataset["controls"]).toBe("hidden");
    fireEvent.pointerMove(root);
    fireEvent.pointerLeave(root);
    expect(root.dataset["controls"]).toBe("hidden");

    // An open menu keeps them.
    fireEvent.pointerMove(root);
    fireEvent.click(screen.getByTestId("rate-menu-open"));
    act(() => vi.advanceTimersByTime(PLAYER_CONTROLS_IDLE_MS));
    expect(root.dataset["controls"]).toBe("shown");
    fireEvent.click(screen.getByTestId("rate-menu-close"));
    expect(root.dataset["controls"]).toBe("hidden");

    // Keyboard focus inside them keeps them; a mouse click's focus does not.
    const matches = vi.spyOn(Element.prototype, "matches").mockImplementation(function (this: Element, selector: string) {
      return selector === ":focus-visible";
    });
    act(() => screen.getByTestId("settings-menu").focus());
    expect(root.dataset["controls"]).toBe("shown");
    act(() => root.focus());
    expect(root.dataset["controls"]).toBe("hidden");
    matches.mockRestore();
    act(() => screen.getByTestId("settings-menu").focus());
    expect(root.dataset["controls"]).toBe("hidden");

    // Paused: always shown.
    fireEvent.pause(video);
    expect(root.dataset["controls"]).toBe("shown");
  });

  it("follows the play mode at the end: loops one file, or asks the list for the next and replays when it says so", async () => {
    settings.endBehavior = "loop_one";
    const first = show();
    expect(first.video.loop).toBe(true);
    first.unmount();

    settings.endBehavior = "loop_list";
    let answer: AdvanceResult = "replay";
    const onEndedAdvance = vi.fn(async () => answer);
    const { video, unmount } = show({ src: "/fixture.mp4", onEndedAdvance });
    expect(video.loop).toBe(false);
    const { play } = playable(video);
    video.currentTime = 99;
    fireEvent.ended(video);
    await act(async () => {
      await Promise.resolve();
    });
    expect(onEndedAdvance).toHaveBeenCalledTimes(1);
    expect(video.currentTime).toBe(0);
    expect(play).toHaveBeenCalledTimes(1);
    answer = "stay";
    video.currentTime = 99;
    fireEvent.ended(video);
    await act(async () => {
      await Promise.resolve();
    });
    expect(onEndedAdvance).toHaveBeenCalledTimes(2);
    expect(video.currentTime).toBe(99);
    expect(play).toHaveBeenCalledTimes(1);
    unmount();

    settings.endBehavior = "pause";
    const paused = show({ src: "/fixture.mp4", onEndedAdvance });
    fireEvent.ended(paused.video);
    expect(onEndedAdvance).toHaveBeenCalledTimes(2);
  });

  it("starts by itself when the autoplay setting is on or the list loop asks for it", () => {
    const off = show();
    expect(off.video.autoplay).toBe(false);
    off.unmount();
    const forced = show({ src: "/fixture.mp4", autoplay: true });
    expect(forced.video.autoplay).toBe(true);
    forced.unmount();
    settings.autoplay = true;
    expect(show().video.autoplay).toBe(true);
  });

  describe("switching between cached qualities", () => {
    const SOURCES = [
      { assetId: "hd", label: "1080P" },
      { assetId: "sd", label: "720P" },
    ];
    const SRC: Record<string, string> = { hd: "/hd.mp4", sd: "/sd.mp4", ld: "/ld.mp4", hd2: "/hd.mp4" };

    /**
     * The page side: the chosen source becomes the active one, with its own file. `sources`
     * replaces the list; `dropOnSelect` removes a source from it once another is chosen, as
     * when a cache is deleted while the player switches.
     */
    function Switcher(props: {
      onSelect?: (assetId: string) => void;
      onEndedAdvance?: () => Promise<AdvanceResult>;
      sameSrc?: boolean;
      sources?: typeof SOURCES;
      dropOnSelect?: string;
    }) {
      const [active, setActive] = useState("hd");
      const [sources, setSources] = useState(props.sources ?? SOURCES);
      return (
        <LocalPlayer
          src={props.sameSrc === true ? "/same.mp4" : (SRC[active] ?? "")}
          sources={sources}
          activeSourceId={active}
          onSelectSource={(assetId) => {
            props.onSelect?.(assetId);
            // Like the page, a source that is no longer listed is not switched to.
            if (!sources.some((source) => source.assetId === assetId)) return;
            if (props.dropOnSelect !== undefined) setSources((list) => list.filter((source) => source.assetId !== props.dropOnSelect));
            setActive(assetId);
          }}
          {...(props.onEndedAdvance === undefined ? {} : { onEndedAdvance: props.onEndedAdvance })}
        />
      );
    }

    function showSwitcher(props: Parameters<typeof Switcher>[0] = {}, controller = new PlayerController()) {
      render(
        <PlayerControllerProvider controller={controller}>
          <Switcher {...props} />
        </PlayerControllerProvider>,
      );
      const root = screen.getByTestId("player-local");
      return { root, current: () => root.querySelector("video") as HTMLVideoElement };
    }

    /** The new file's metadata arrives with `seconds` of length. */
    function loaded(video: HTMLVideoElement, seconds: number): void {
      Object.defineProperty(video, "duration", { configurable: true, value: seconds });
      fireEvent.loadedMetadata(video);
    }

    it("puts the quality button first in the right-hand group, only when there are sources", () => {
      const { root } = showSwitcher();
      const order = [...root.querySelectorAll<HTMLElement>("[data-control]")].map((element) => element.dataset["control"]);
      expect(order).toEqual(["play", "clock", "rate", "quality", "volume", "settings", "fullscreen"]);
      expect(within(root).getByTestId("quality-active").textContent).toBe("1080P");
      expect(menus.containers.at(-1)).toBe(root);
    });

    it("offers no quality button for an audio-only file", () => {
      const { root } = show({ src: "/a.mp3", audioOnly: true, sources: SOURCES, activeSourceId: "hd" });
      expect(root.querySelector("[data-control='quality']")).toBeNull();
    });

    it("keeps the controls shown while the quality menu is open", () => {
      vi.useFakeTimers();
      const { root, current } = showSwitcher();
      playable(current()).play.call(current());
      fireEvent.pointerMove(root);
      fireEvent.click(within(root).getByTestId("quality-menu-open"));
      act(() => vi.advanceTimersByTime(PLAYER_CONTROLS_IDLE_MS + 1));
      expect(root.dataset["controls"]).toBe("shown");
    });

    it("loads the new file in a new element, resumes where it was and keeps playing and the speed", () => {
      settings.autoplay = true;
      const { root, current } = showSwitcher();
      const first = current();
      playable(first);
      void first.play();
      first.currentTime = 42;
      fireEvent.click(within(root).getByTestId("rate-menu"));
      expect(first.playbackRate).toBe(1.5);
      fireEvent.click(within(root).getByTestId("quality-item-sd"));
      const second = current();
      expect(second).not.toBe(first);
      expect(second.getAttribute("src")).toBe("/sd.mp4");
      // Nothing starts by itself while switching, whatever the autoplay setting says.
      expect(second.autoplay).toBe(false);
      expect(second.playbackRate).toBe(1.5);
      const { play } = playable(second);
      loaded(second, 100);
      expect(second.currentTime).toBe(42);
      expect(play).toHaveBeenCalledTimes(1);
      expect(second.autoplay).toBe(false);
      expect(within(root).getByTestId("quality-active").textContent).toBe("720P");
    });

    it("stays paused when it was paused, and clamps to the end of a shorter file", () => {
      const { root, current } = showSwitcher();
      const first = current();
      first.currentTime = 42;
      fireEvent.click(within(root).getByTestId("quality-item-sd"));
      const second = current();
      const { play } = playable(second);
      loaded(second, 30);
      expect(second.currentTime).toBe(30);
      expect(play).not.toHaveBeenCalled();
    });

    it("reloads even when the new source has the same URL", () => {
      const { root, current } = showSwitcher({ sameSrc: true });
      const first = current();
      first.currentTime = 7;
      fireEvent.click(within(root).getByTestId("quality-item-sd"));
      const second = current();
      expect(second).not.toBe(first);
      expect(second.getAttribute("src")).toBe("/same.mp4");
      loaded(second, 100);
      expect(second.currentTime).toBe(7);
    });

    it("goes back to the previous file with a notice when the new one fails to load", () => {
      const onSelect = vi.fn<(assetId: string) => void>();
      const { root, current } = showSwitcher({ onSelect });
      const first = current();
      playable(first);
      void first.play();
      first.currentTime = 12;
      fireEvent.click(within(root).getByTestId("quality-item-sd"));
      fireEvent.error(current());
      expect(onSelect.mock.calls).toEqual([["sd"], ["hd"]]);
      const third = current();
      expect(third.getAttribute("src")).toBe("/hd.mp4");
      expect(within(root).getByTestId("player-notice").textContent).toBe("无法加载所选清晰度，已切回 1080P");
      const { play } = playable(third);
      loaded(third, 100);
      expect(third.currentTime).toBe(12);
      expect(play).toHaveBeenCalledTimes(1);
      // A failure outside a switch is not a reason to switch.
      fireEvent.error(third);
      expect(onSelect).toHaveBeenCalledTimes(2);
    });

    it("keeps the position and play state of the first pick when another quality is picked before it loaded", () => {
      const onSelect = vi.fn<(assetId: string) => void>();
      const { root, current } = showSwitcher({ onSelect, sources: [...SOURCES, { assetId: "ld", label: "480P" }] });
      const first = current();
      playable(first);
      void first.play();
      first.currentTime = 42;
      fireEvent.click(within(root).getByTestId("quality-item-sd"));
      // The 720p file is still loading: its element reads 0 and paused.
      const second = current();
      playable(second);
      expect(second.currentTime).toBe(0);
      fireEvent.click(within(root).getByTestId("quality-item-ld"));
      const third = current();
      expect(third.getAttribute("src")).toBe("/ld.mp4");
      const { play } = playable(third);
      loaded(third, 100);
      expect(third.currentTime).toBe(42);
      expect(play).toHaveBeenCalledTimes(1);
      expect(onSelect.mock.calls).toEqual([["sd"], ["ld"]]);
    });

    it("falls back to the file that last played when a re-picked quality fails", () => {
      const onSelect = vi.fn<(assetId: string) => void>();
      const { root, current } = showSwitcher({ onSelect, sources: [...SOURCES, { assetId: "ld", label: "480P" }] });
      current().currentTime = 21;
      fireEvent.click(within(root).getByTestId("quality-item-sd"));
      fireEvent.click(within(root).getByTestId("quality-item-ld"));
      fireEvent.error(current());
      expect(onSelect.mock.calls).toEqual([["sd"], ["ld"], ["hd"]]);
      expect(within(root).getByTestId("player-notice").textContent).toBe("无法加载所选清晰度，已切回 1080P");
      loaded(current(), 100);
      expect(current().currentTime).toBe(21);
    });

    it("ends the switch with a notice when the file to fall back to is gone too", async () => {
      settings.endBehavior = "loop_list";
      const onSelect = vi.fn<(assetId: string) => void>();
      const onEndedAdvance = vi.fn(async (): Promise<AdvanceResult> => "stay");
      const { root, current } = showSwitcher({ onSelect, onEndedAdvance, dropOnSelect: "hd" });
      fireEvent.click(within(root).getByTestId("quality-item-sd"));
      fireEvent.error(current());
      // Nothing to go back to: no request for the deleted file, and the plain failure notice.
      expect(onSelect.mock.calls).toEqual([["sd"]]);
      expect(within(root).getByTestId("player-notice").textContent).toBe("无法加载所选清晰度");
      // The switch is over, so the end of the video steps the list loop again.
      fireEvent.ended(current());
      await act(async () => {
        await Promise.resolve();
      });
      expect(onEndedAdvance).toHaveBeenCalledTimes(1);
    });

    it("lets a seek during the switch win over the carried position", () => {
      const controller = new PlayerController();
      const { root, current } = showSwitcher({}, controller);
      const first = current();
      playable(first);
      void first.play();
      first.currentTime = 42;
      fireEvent.click(within(root).getByTestId("quality-item-sd"));
      act(() => controller.seek(90_000));
      const second = current();
      const { play } = playable(second);
      loaded(second, 100);
      expect(second.currentTime).toBe(90);
      expect(play).toHaveBeenCalledTimes(1);
    });

    it("steps the arrow keys from the carried position during the switch", () => {
      const { root, current } = showSwitcher();
      current().currentTime = 42;
      fireEvent.click(within(root).getByTestId("quality-item-sd"));
      fireEvent.keyDown(root, { key: "ArrowRight" });
      loaded(current(), 100);
      expect(current().currentTime).toBe(42 + PLAYER_SKIP_SECONDS);
    });

    it("lets a pause during the switch win over the carried play state", () => {
      const { root, current } = showSwitcher();
      const first = current();
      playable(first);
      void first.play();
      first.currentTime = 42;
      fireEvent.click(within(root).getByTestId("quality-item-sd"));
      const second = current();
      const { play } = playable(second);
      fireEvent.click(root.querySelector("[data-control='play']") as HTMLElement);
      loaded(second, 100);
      expect(second.currentTime).toBe(42);
      expect(play).not.toHaveBeenCalled();
      expect(second.paused).toBe(true);
      expect(root.querySelector("[data-control='play']")?.getAttribute("aria-label")).toBe("播放");
    });

    it("does not step the list loop when the old file ends during the switch", async () => {
      settings.endBehavior = "loop_list";
      const onEndedAdvance = vi.fn(async (): Promise<AdvanceResult> => "stay");
      const { root, current } = showSwitcher({ onEndedAdvance });
      fireEvent.click(within(root).getByTestId("quality-item-sd"));
      fireEvent.ended(current());
      await act(async () => {
        await Promise.resolve();
      });
      expect(onEndedAdvance).not.toHaveBeenCalled();
      loaded(current(), 100);
      fireEvent.ended(current());
      await act(async () => {
        await Promise.resolve();
      });
      expect(onEndedAdvance).toHaveBeenCalledTimes(1);
    });

    it("carries the position over when the page replaces the file by itself", () => {
      const controller = new PlayerController();
      const view = (activeSourceId: string) => (
        <PlayerControllerProvider controller={controller}>
          <LocalPlayer src="/hd.mp4" sources={SOURCES} activeSourceId={activeSourceId} onSelectSource={() => undefined} />
        </PlayerControllerProvider>
      );
      const { rerender } = render(view("hd"));
      const root = screen.getByTestId("player-local");
      const first = root.querySelector("video") as HTMLVideoElement;
      first.currentTime = 33;
      rerender(view("hd2"));
      const second = root.querySelector("video") as HTMLVideoElement;
      expect(second).not.toBe(first);
      loaded(second, 100);
      expect(second.currentTime).toBe(33);
    });
  });
});

describe("LocalPlayer remembered position", () => {
  it("places the video at the remembered position without starting it, and says so", () => {
    const controller = new PlayerController();
    controller.offerResume(754_000);
    const { video } = show({ src: "/fixture.mp4" }, controller);
    expect(Math.abs(video.currentTime * 1000 - 754_000)).toBeLessThanOrEqual(PLAYER_SEEK_TOLERANCE_MS);
    expect(video.autoplay).toBe(false);
    expect(video.paused).toBe(true);
    expect(controller.resumeNotice).toBe(754_000);
  });

  it("stays at 0 when the user or a deep link already chose where to be", () => {
    const deepLinked = new PlayerController();
    deepLinked.suppressResume();
    deepLinked.offerResume(754_000);
    const first = show({ src: "/fixture.mp4" }, deepLinked);
    expect(first.video.currentTime).toBe(0);
    expect(deepLinked.resumeNotice).toBeUndefined();
    first.unmount();

    const seeked = new PlayerController();
    seeked.offerResume(754_000);
    seeked.seek(42_000);
    const second = show({ src: "/fixture.mp4" }, seeked);
    expect(second.video.currentTime).toBe(42);
  });

  it("does not resume again when the quality is switched: the switch carries the position itself", () => {
    const controller = new PlayerController();
    controller.offerResume(754_000);
    const view = (activeSourceId: string) => (
      <PlayerControllerProvider controller={controller}>
        <LocalPlayer
          src="/hd.mp4"
          sources={[
            { assetId: "hd", label: "1080P" },
            { assetId: "sd", label: "720P" },
          ]}
          activeSourceId={activeSourceId}
          onSelectSource={() => undefined}
        />
      </PlayerControllerProvider>
    );
    const { rerender } = render(view("hd"));
    const root = screen.getByTestId("player-local");
    const first = root.querySelector("video") as HTMLVideoElement;
    first.currentTime = 800;
    rerender(view("sd"));
    const second = root.querySelector("video") as HTMLVideoElement;
    Object.defineProperty(second, "duration", { configurable: true, value: 3_600 });
    fireEvent.loadedMetadata(second);
    expect(second.currentTime).toBe(800);
  });

  it("reports playing, pausing, the end and the length to the page", () => {
    const controller = new PlayerController();
    const events: string[] = [];
    controller.onPlayback((event) => events.push(event));
    const { video } = show({ src: "/fixture.mp4" }, controller);
    Object.defineProperty(video, "duration", { configurable: true, value: 3_725 });
    fireEvent.loadedMetadata(video);
    expect(controller.durationMs()).toBe(3_725_000);
    fireEvent.play(video);
    fireEvent.pause(video);
    fireEvent.ended(video);
    expect(events).toEqual(["play", "pause", "ended"]);
  });

  describe("playing a range", () => {
    function playingRange() {
      const controller = new PlayerController();
      const shown = show({ src: "/fixture.mp4" }, controller);
      const { play, pause } = playable(shown.video);
      act(() => {
        controller.playRange(10_000, 14_000);
      });
      const at = (seconds: number): void => {
        shown.video.currentTime = seconds;
        fireEvent.timeUpdate(shown.video);
      };
      return { ...shown, play, pause, at };
    }

    it("jumps, plays and pauses the video at the end of the range", () => {
      const { controller, video, play, pause, at } = playingRange();
      expect(video.currentTime).toBe(10);
      expect(play).toHaveBeenCalledOnce();
      at(10.2);
      expect(pause).not.toHaveBeenCalled();
      vi.useFakeTimers();
      try {
        vi.advanceTimersByTime(4_000);
        at(14.05);
      } finally {
        vi.useRealTimers();
      }
      expect(pause).toHaveBeenCalledOnce();
      expect(controller.playingRange()).toBeUndefined();
    });

    it.each([
      ["the arrow keys", (root: HTMLElement) => fireEvent.keyDown(root, { key: "ArrowRight" })],
      ["the play / pause button", () => fireEvent.click(screen.getByRole("button", { name: "暂停" }))],
      ["a click on the picture", (_root: HTMLElement, video: HTMLVideoElement) => fireEvent.click(video)],
    ])("lets the user take over with %s", (_name, act) => {
      const { controller, root, video, at } = playingRange();
      at(10.2);
      act(root, video);
      expect(controller.playingRange()).toBeUndefined();
    });

    it("lets the user take over by dragging the seek bar", () => {
      const { controller, video, at } = playingRange();
      Object.defineProperty(video, "duration", { configurable: true, value: 600 });
      fireEvent.loadedMetadata(video);
      at(10.2);
      fireEvent.change(screen.getByTestId("player-seek"), { target: { value: "120000" } });
      expect(controller.playingRange()).toBeUndefined();
    });
  });

  it("starts at 0 and plays on the restart button", () => {
    const controller = new PlayerController();
    controller.offerResume(754_000);
    const { video } = show({ src: "/fixture.mp4" }, controller);
    const { play } = playable(video);
    act(() => controller.restart());
    expect(video.currentTime).toBe(0);
    expect(play).toHaveBeenCalledOnce();
  });
});

describe("LocalPlayer frame height", () => {
  const SCOPE = { userId: "u1", contentId: "c1" };
  const layout = { width: 640, viewport: 800 };
  const observers: Array<() => void> = [];

  beforeEach(() => {
    layout.width = 640;
    layout.viewport = 800;
    observers.length = 0;
    // jsdom lays nothing out: the player reports the layout's width and the column its visible height.
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.dataset["testid"] === "player-local" ? layout.width : 0;
    });
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.dataset["testid"] === "column" ? layout.viewport : 0;
    });
    vi.stubGlobal(
      "ResizeObserver",
      class {
        private readonly callback: () => void;
        constructor(callback: () => void) {
          this.callback = callback;
        }
        observe(): void {
          observers.push(this.callback);
        }
        disconnect(): void {
          const index = observers.indexOf(this.callback);
          if (index >= 0) observers.splice(index, 1);
        }
      },
    );
  });

  /** Resizes the window: the player's width and the column's visible height change and the observers fire. */
  function resize(next: { width?: number; viewport?: number }): void {
    if (next.width !== undefined) layout.width = next.width;
    if (next.viewport !== undefined) layout.viewport = next.viewport;
    act(() => {
      for (const callback of [...observers]) callback();
    });
  }

  function inColumn(props: Parameters<typeof LocalPlayer>[0]) {
    const controller = new PlayerController();
    const result = render(
      <div style={{ overflowY: "auto" }} data-testid="column">
        <PlayerControllerProvider controller={controller}>
          <LocalPlayer {...props} />
        </PlayerControllerProvider>
      </div>,
    );
    const root = screen.getByTestId("player-local");
    return { ...result, root, video: () => root.querySelector("video") as HTMLVideoElement };
  }

  function metadata(video: HTMLVideoElement, width: number, height: number): void {
    Object.defineProperty(video, "videoWidth", { configurable: true, value: width });
    Object.defineProperty(video, "videoHeight", { configurable: true, value: height });
    fireEvent.loadedMetadata(video);
  }

  function heightOf(root: HTMLElement): number {
    return Number.parseFloat(root.style.height);
  }

  it("keeps 16:9 for a landscape video", () => {
    const { root, video } = inColumn({ src: "/wide.mp4" });
    expect(heightOf(root)).toBeCloseTo(360);
    metadata(video(), 1920, 1080);
    expect(heightOf(root)).toBeCloseTo(360);
    expect(root.className).toContain("aspect-video");
  });

  it("grows a portrait video up to its share of the column's visible height and follows the column as it resizes", () => {
    const { root, video } = inColumn({ src: "/tall.mp4" });
    metadata(video(), 1080, 1920);
    expect(heightOf(root)).toBeCloseTo(PLAYER_PORTRAIT_MAX_VIEWPORT_RATIO * 800);
    resize({ viewport: 1000 });
    expect(heightOf(root)).toBeCloseTo(PLAYER_PORTRAIT_MAX_VIEWPORT_RATIO * 1000);
    // A very short column: never below the 16:9 height.
    resize({ viewport: 200 });
    expect(heightOf(root)).toBeCloseTo(360);
    // A narrower player in a tall column: the whole picture where it fits under the cap.
    resize({ width: 200, viewport: 2000 });
    expect(heightOf(root)).toBeCloseTo(Math.min((200 * 1920) / 1080, PLAYER_PORTRAIT_MAX_VIEWPORT_RATIO * 2000));
  });

  it("shows a square video whole when it fits under the cap", () => {
    const { root, video } = inColumn({ src: "/square.mp4" });
    layout.viewport = 2000;
    metadata(video(), 1000, 1000);
    resize({});
    expect(heightOf(root)).toBeCloseTo(640);
  });

  it("follows a window resize without a ResizeObserver", () => {
    vi.unstubAllGlobals();
    vi.stubGlobal("ResizeObserver", undefined);
    const { root, video } = inColumn({ src: "/tall.mp4" });
    metadata(video(), 1080, 1920);
    layout.viewport = 1000;
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(heightOf(root)).toBeCloseTo(PLAYER_PORTRAIT_MAX_VIEWPORT_RATIO * 1000);
  });

  it("lays out a file opened again with its remembered ratio before its first frame", () => {
    const first = inColumn({ src: "/tall.mp4", activeSourceId: "a1", ratioScope: SCOPE });
    metadata(first.video(), 1080, 1920);
    first.unmount();
    const again = inColumn({ src: "/tall.mp4", activeSourceId: "a1", ratioScope: SCOPE });
    expect(heightOf(again.root)).toBeCloseTo(PLAYER_PORTRAIT_MAX_VIEWPORT_RATIO * 800);
    // Opened again, it starts at its height: nothing eases in.
    expect(again.root.className).not.toContain("transition-[height]");
  });

  it("remembers the ratio under `ratioSourceId` when the source id changes with every session", () => {
    const first = inColumn({ src: "/s1.mp4", activeSourceId: "play-1", ratioSourceId: "stream", ratioScope: SCOPE });
    metadata(first.video(), 1080, 1920);
    first.unmount();
    const again = inColumn({ src: "/s2.mp4", activeSourceId: "play-2", ratioSourceId: "stream", ratioScope: SCOPE });
    expect(heightOf(again.root)).toBeCloseTo(PLAYER_PORTRAIT_MAX_VIEWPORT_RATIO * 800);
  });

  it("does not use a ratio remembered for another file, Content or user", () => {
    const first = inColumn({ src: "/tall.mp4", activeSourceId: "a1", ratioScope: SCOPE });
    metadata(first.video(), 1080, 1920);
    first.unmount();
    for (const props of [
      { activeSourceId: "a2", ratioScope: SCOPE },
      { activeSourceId: "a1", ratioScope: { ...SCOPE, contentId: "c2" } },
      { activeSourceId: "a1", ratioScope: { ...SCOPE, userId: "u2" } },
    ]) {
      const other = inColumn({ src: "/tall.mp4", ...props });
      expect(heightOf(other.root)).toBeCloseTo(360);
      other.unmount();
    }
  });

  it("ignores a remembered value outside [0.25, 16/9] or not finite", () => {
    for (const ratio of [0.1, 3, "0.5", null]) {
      localStorage.setItem("amber.player.ratios", JSON.stringify([{ ...SCOPE, assetId: "a1", ratio }]));
      const view = inColumn({ src: "/tall.mp4", activeSourceId: "a1", ratioScope: SCOPE });
      expect(heightOf(view.root)).toBeCloseTo(360);
      view.unmount();
    }
  });

  it("plays on with nothing remembered when storage throws", () => {
    // Only the ratio memory fails; the player's other settings read as usual.
    const getItem = Storage.prototype.getItem;
    const setItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (this: Storage, key: string) {
      if (key === "amber.player.ratios") throw new Error("denied");
      return getItem.call(this, key);
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === "amber.player.ratios") throw new Error("denied");
      setItem.call(this, key, value);
    });
    const { root, video } = inColumn({ src: "/tall.mp4", activeSourceId: "a1", ratioScope: SCOPE });
    expect(heightOf(root)).toBeCloseTo(360);
    metadata(video(), 1080, 1920);
    expect(heightOf(root)).toBeCloseTo(PLAYER_PORTRAIT_MAX_VIEWPORT_RATIO * 800);
  });

  it("keeps the frame while a quality switch loads the next file, then takes that file's own ratio", () => {
    layout.viewport = 2000;
    function Switch() {
      const [active, setActive] = useState("hd");
      return (
        <LocalPlayer
          src={`/${active}.mp4`}
          sources={[
            { assetId: "hd", label: "1080P" },
            { assetId: "sd", label: "720P" },
          ]}
          activeSourceId={active}
          onSelectSource={setActive}
          ratioScope={SCOPE}
        />
      );
    }
    render(
      <div style={{ overflowY: "auto" }} data-testid="column">
        <PlayerControllerProvider controller={new PlayerController()}>
          <Switch />
        </PlayerControllerProvider>
      </div>,
    );
    const root = screen.getByTestId("player-local");
    metadata(root.querySelector("video") as HTMLVideoElement, 1080, 1920);
    const tall = heightOf(root);
    fireEvent.click(within(root).getByTestId("quality-item-sd"));
    expect(heightOf(root)).toBeCloseTo(tall);
    metadata(root.querySelector("video") as HTMLVideoElement, 720, 720);
    expect(heightOf(root)).toBeCloseTo(640);
  });

  it("eases to a newly known ratio, with no motion when reduced motion is asked for", () => {
    vi.useFakeTimers();
    const { root, video } = inColumn({ src: "/tall.mp4" });
    expect(root.className).not.toContain("transition-[height]");
    metadata(video(), 1080, 1920);
    expect(root.className).toContain("transition-[height]");
    expect(root.className).toContain("duration-150");
    expect(root.className).toContain("motion-reduce:transition-none");
    act(() => vi.advanceTimersByTime(150));
    // Done easing: a resize afterwards follows the window at once.
    expect(root.className).not.toContain("transition-[height]");
  });

  it("keeps the plain frame for an audio-only file and in fullscreen, and keeps the picture cover", () => {
    localStorage.setItem("amber.player.ratios", JSON.stringify([{ ...SCOPE, assetId: "a1", ratio: 0.5625 }]));
    const audio = inColumn({ src: "/a.mp3", audioOnly: true, activeSourceId: "a1", ratioScope: SCOPE });
    expect(audio.root.style.height).toBe("");
    expect(within(audio.root).queryByTestId("player-picture-cover")).toBeNull();
    audio.unmount();

    const { request } = fakeFullscreen();
    const { root } = inColumn({ src: "/tall.mp4", activeSourceId: "a1", ratioScope: SCOPE });
    expect(within(root).getByTestId("player-picture-cover")).toBeTruthy();
    expect(heightOf(root)).toBeCloseTo(PLAYER_PORTRAIT_MAX_VIEWPORT_RATIO * 800);
    fireEvent.click(screen.getByTestId("player-fullscreen"));
    expect(request).toHaveBeenCalledOnce();
    expect(root.style.height).toBe("");
    fireEvent.keyDown(root, { key: "Escape" });
    expect(heightOf(root)).toBeCloseTo(PLAYER_PORTRAIT_MAX_VIEWPORT_RATIO * 800);
  });
});

describe("LocalPlayer handing failed sources to the page", () => {
  function Host(props: { onSourceError: () => void; source: { id: string; src: string } }) {
    return <LocalPlayer src={props.source.src} activeSourceId={props.source.id} autoplay onSourceError={props.onSourceError} />;
  }

  function mount(onSourceError: () => void) {
    const controller = new PlayerController();
    const view = (source: { id: string; src: string }) => (
      <PlayerControllerProvider controller={controller}>
        <Host onSourceError={onSourceError} source={source} />
      </PlayerControllerProvider>
    );
    const result = render(view({ id: "p1", src: "/p1.mp4" }));
    const current = () => screen.getByTestId("player-local").querySelector("video") as HTMLVideoElement;
    return { ...result, current, swapTo: (id: string) => result.rerender(view({ id, src: `/${id}.mp4` })) };
  }

  it("reports the failure instead of going back to another quality, and the next source takes over the position and play state", () => {
    const onSourceError = vi.fn();
    const { current, swapTo } = mount(onSourceError);
    const first = current();
    const { play } = playable(first);
    void play;
    first.currentTime = 42;
    fireEvent.play(first);
    fireEvent.error(first);
    expect(onSourceError).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("player-notice")).toBeNull();
    swapTo("p2");
    const second = current();
    expect(second).not.toBe(first);
    // A swapped-in file never autoplays: the restore decides.
    expect(second.autoplay).toBe(false);
    const started = playable(second);
    fireEvent.loadedMetadata(second);
    expect(second.currentTime).toBe(42);
    expect(started.play).toHaveBeenCalledTimes(1);
  });

  it("keeps a paused file paused, and keeps the carried state when the next source fails too", () => {
    const onSourceError = vi.fn();
    const { current, swapTo } = mount(onSourceError);
    const first = current();
    playable(first);
    fireEvent.play(first);
    first.currentTime = 30;
    fireEvent.pause(first);
    fireEvent.error(first);
    swapTo("p2");
    // Fails before loading: the state of the first file still waits for the next one.
    fireEvent.error(current());
    expect(onSourceError).toHaveBeenCalledTimes(2);
    swapTo("p3");
    const third = current();
    const started = playable(third);
    fireEvent.loadedMetadata(third);
    expect(third.currentTime).toBe(30);
    expect(started.play).not.toHaveBeenCalled();
  });

  it("means to play a file that failed before it started, when it was set to autoplay", () => {
    const { current, swapTo } = mount(vi.fn());
    fireEvent.error(current());
    swapTo("p2");
    const second = current();
    const started = playable(second);
    fireEvent.loadedMetadata(second);
    expect(started.play).toHaveBeenCalledTimes(1);
  });
});
