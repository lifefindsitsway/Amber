import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { FailedPlayer } from "../../../src/web/player/player-panels.tsx";

describe("FailedPlayer", () => {
  it("says the player cannot play and offers caching and the original page", () => {
    const onCache = vi.fn();
    render(<FailedPlayer originalUrl="https://example.com/v" onCache={onCache} />);
    expect(screen.getByTestId("player-failed").textContent).toContain("无法在此播放该视频");
    expect(screen.queryByTestId("player-stream-retry")).toBeNull();
    expect(screen.queryByTestId("player-failed-note")).toBeNull();
    fireEvent.click(screen.getByTestId("player-cache"));
    expect(onCache).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("link", { name: "在原平台打开" }).getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("adds 「重试」 and a note, and leads with the action marked primary", () => {
    const onRetry = vi.fn();
    const { rerender } = render(<FailedPlayer onCache={() => undefined} onRetry={onRetry} primary="retry" note="原因" testId="player-stream-failed" />);
    expect(screen.getByTestId("player-failed-note").textContent).toBe("原因");
    expect(screen.getByTestId("player-stream-retry").className).toContain("bg-accent-glow");
    expect(screen.getByTestId("player-cache").className).not.toContain("bg-accent-glow");
    fireEvent.click(screen.getByTestId("player-stream-retry"));
    expect(onRetry).toHaveBeenCalledTimes(1);
    rerender(<FailedPlayer onCache={() => undefined} onRetry={onRetry} primary="cache" />);
    expect(screen.getByTestId("player-cache").className).toContain("bg-accent-glow");
    expect(screen.getByTestId("player-stream-retry").className).not.toContain("bg-accent-glow");
  });

  it("keeps the frame height it is given", () => {
    render(<FailedPlayer style={{ height: 480 }} />);
    expect(screen.getByTestId("player-failed").style.height).toBe("480px");
  });
});
