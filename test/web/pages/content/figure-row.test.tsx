import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { FIGURE_WIDTH_LARGE, FIGURE_WIDTH_MEDIUM, FIGURE_WIDTH_MIN_RATIO, FIGURE_WIDTH_SMALL } from "../../../../src/shared/defaults.ts";
import { draggedWidth, FigureRowProvider, FigureRowView, type FigureRowController } from "../../../../src/web/pages/content/figure-row.tsx";
import { figure as figureDto } from "../../../fixtures/web/figure-insert.tsx";
import { renderApp } from "../../../fixtures/web/render.tsx";

describe("draggedWidth", () => {
  const column = { centerX: 500, columnPx: 800 };
  it("is twice the pointer's distance from the centre as a share of the column", () => {
    expect(draggedWidth({ ...column, pointerX: 500 + 220 })).toBe(0.55);
  });
  it("snaps to a preset when close to it", () => {
    expect(draggedWidth({ ...column, pointerX: 500 + 0.42 * 400 })).toBe(FIGURE_WIDTH_SMALL);
    expect(draggedWidth({ ...column, pointerX: 500 + 0.68 * 400 })).toBe(FIGURE_WIDTH_MEDIUM);
    expect(draggedWidth({ ...column, pointerX: 500 + 0.97 * 400 })).toBe(FIGURE_WIDTH_LARGE);
  });
  it("stays within the allowed widths", () => {
    expect(draggedWidth({ ...column, pointerX: 510 })).toBe(FIGURE_WIDTH_MIN_RATIO);
    expect(draggedWidth({ ...column, pointerX: 2000 })).toBe(FIGURE_WIDTH_LARGE);
    expect(draggedWidth({ centerX: 0, columnPx: 0, pointerX: 10 })).toBe(FIGURE_WIDTH_LARGE);
  });
});

describe("FigureRowView: downloading", () => {
  function controller(overrides: Partial<FigureRowController> = {}): FigureRowController {
    return {
      contentId: "c1",
      speakers: new Map(),
      gutter: false,
      moves: () => ({ up: false, down: false, playback: false, capture: false, blocked: "显示完整原文后才能移动插图" }),
      move: vi.fn(),
      seek: vi.fn(),
      saveCaption: vi.fn(async () => ({ kind: "failed" as const, error: undefined })),
      setWidth: vi.fn(),
      remove: vi.fn(),
      undo: vi.fn(),
      download: vi.fn(async () => undefined),
      holdCaption: vi.fn(),
      startDrag: vi.fn(),
      dragging: undefined,
      highlighted: undefined,
      notice: () => undefined,
      ...overrides,
    };
  }

  function showRow(value: FigureRowController) {
    const figure = figureDto({ id: "F" });
    vi.stubGlobal("fetch", async (input: string) =>
      String(input) === "/api/figures/F/image" ? new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/webp" } }) : new Response(null, { status: 404 }),
    );
    renderApp(
      <FigureRowProvider value={value}>
        <FigureRowView row={{ kind: "figure", figure, deleted: false, gap: 1, spaceAfterEm: 1 }} typography={{ fontSize: 16, lineHeight: 1.8 }} />
      </FigureRowProvider>,
    );
    return figure;
  }

  it("offers 「下载图片」 in the figure's menu right before the caption entry, even while moving is off", async () => {
    const value = controller();
    const figure = showRow(value);
    fireEvent.keyDown(screen.getByTestId("figure-menu"), { key: "Enter" });
    const menu = await screen.findByRole("menu");
    const entries = within(menu).getAllByRole("menuitem").map((item) => item.getAttribute("data-testid"));
    expect(entries.indexOf("figure-menu-download")).toBe(entries.indexOf("figure-menu-caption") - 1);
    const download = within(menu).getByTestId("figure-menu-download");
    expect(download.textContent).toBe("下载图片");
    expect(download.getAttribute("aria-disabled")).toBeNull();
    expect(within(menu).getByTestId("figure-menu-up").getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(download);
    expect(value.download).toHaveBeenCalledWith(figure);
  });

  it("has a download button beside the zoomed view's close button that keeps the view open, and says a failure there", async () => {
    const value = controller({ download: vi.fn(async () => "下载失败，请重试") });
    showRow(value);
    const open = screen.getByTestId<HTMLButtonElement>("figure-zoom-open");
    await waitFor(() => expect(open.disabled).toBe(false));
    fireEvent.click(open);
    const zoom = await screen.findByTestId("figure-zoom");
    // The close button still takes focus first, so the first Esc closes the view.
    expect(document.activeElement?.getAttribute("aria-label")).toBe("关闭");
    const download = within(zoom).getByTestId("figure-zoom-download");
    expect(download.getAttribute("aria-label")).toBe("下载图片");
    fireEvent.click(download);
    expect(value.download).toHaveBeenCalledTimes(1);
    expect((await within(zoom).findByTestId("figure-zoom-download-error")).textContent).toBe("下载失败，请重试");
    expect(screen.getByTestId("figure-zoom")).toBeTruthy();
  });
});
