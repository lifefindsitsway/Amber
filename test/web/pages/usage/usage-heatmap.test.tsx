import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import i18next from "i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { UsageSummaryResponse } from "../../../../src/shared/dto/usage-analytics.ts";
import { heatmapDayText, UsageHeatmap, type UsageHeatmapProps } from "../../../../src/web/pages/usage/usage-heatmap.tsx";
import { heatmapWindow } from "../../../../src/web/pages/usage/usage-heatmap-scale.ts";
import { beijing, SCENARIO_NOW } from "../../../fixtures/usage/builders.ts";
import { summaryResponse } from "../../../fixtures/usage/engine.ts";
import { SCENARIOS, type ScenarioId } from "../../../fixtures/usage/scenarios.ts";
import { renderApp } from "../../../fixtures/web/render.tsx";

const WINDOW = heatmapWindow(SCENARIO_NOW);

function responseOf(scenario: ScenarioId): UsageSummaryResponse {
  return summaryResponse(SCENARIOS[scenario](), { range: "custom", from: WINDOW.from, to: WINDOW.to, granularity: "day", displayCurrency: "CNY" });
}

function mount(overrides: Partial<UsageHeatmapProps> = {}) {
  const onOpenDay = vi.fn<(start: number) => void>();
  const onRetry = vi.fn<() => void>();
  const props: UsageHeatmapProps = {
    window: WINDOW,
    response: responseOf("year"),
    pending: false,
    failed: false,
    stale: false,
    currency: "CNY",
    selectedDay: undefined,
    onRetry,
    onOpenDay,
    ...overrides,
  };
  const view = renderApp(<UsageHeatmap {...props} />);
  return { onOpenDay, onRetry, view, props };
}

const cellOf = (date: string): HTMLElement => {
  const found = screen.getAllByTestId("usage-heatmap-cell").find((cell) => cell.getAttribute("data-date") === date);
  if (found === undefined) throw new Error(`no square for ${date}`);
  return found;
};

const tooltipText = async (): Promise<string> => (await screen.findAllByTestId("usage-heatmap-tooltip"))[0]?.textContent ?? "";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the heat map card", () => {
  it("has its title, subtitle and a five-step legend from few to many", () => {
    mount();
    const card = screen.getByTestId("usage-heatmap");
    expect(within(card).getByRole("heading", { name: "用量热力图" })).toBeTruthy();
    expect(card.textContent).toContain("近一年 · 按调用次数");
    const legend = screen.getByTestId("usage-heatmap-legend");
    expect(legend.textContent).toBe("少多");
    const swatches = [...legend.querySelectorAll("span[style]")].map((swatch) => (swatch as HTMLElement).style.background);
    expect(swatches).toEqual([0, 1, 2, 3, 4].map((level) => `var(--usage-heat-${level})`));
    expect(card.textContent).toContain("北京时间");
    expect(within(card).getByRole("button", { name: "按日期查看" })).toBeTruthy();
  });

  it("is a grid of seven weekday rows, one square per day up to today and none after", () => {
    mount();
    const grid = screen.getByRole("grid");
    const rows = within(grid).getAllByRole("row");
    expect(rows).toHaveLength(7);
    // 2026-11-06 is a Friday: Monday to Friday have 53 squares, the weekend 52.
    expect(rows.map((row) => within(row).getAllByRole("gridcell").length)).toEqual([53, 53, 53, 53, 53, 52, 52]);
    const dates = screen.getAllByTestId("usage-heatmap-cell").map((cell) => cell.getAttribute("data-date") ?? "");
    expect(dates.sort().at(-1)).toBe("2026-11-06");
    expect(dates.sort()[0]).toBe("2025-11-03");
    expect(screen.getByTestId("usage-heatmap-weekdays").textContent).toBe("周一周三周五周日");
    expect(screen.getAllByTestId("usage-heatmap-month").map((label) => label.textContent)).toEqual(["12月", "1月", "2月", "3月", "4月", "5月", "6月", "7月", "8月", "9月", "10月", "11月"]);
  });

  it("colours by the number of calls only, with the busiest day darkest and empty days at level 0", () => {
    mount();
    const levels = screen.getAllByTestId("usage-heatmap-cell").map((cell) => Number(cell.getAttribute("data-level")));
    expect(new Set(levels)).toEqual(new Set([0, 1, 2, 3, 4]));
    expect(cellOf("2026-03-03").getAttribute("data-level")).toBe("4");
    expect(cellOf("2026-03-03").style.background).toBe("var(--usage-heat-4)");
    const quiet = screen.getAllByTestId("usage-heatmap-cell").find((cell) => cell.getAttribute("data-level") === "0") as HTMLElement;
    expect(quiet.style.background).toBe("var(--usage-heat-0)");
  });

  it("shows the empty grid and a hint when there were no calls at all", () => {
    mount({ response: responseOf("empty") });
    expect(screen.getAllByTestId("usage-heatmap-cell").every((cell) => cell.getAttribute("data-level") === "0")).toBe(true);
    expect(screen.getByTestId("usage-heatmap-empty").textContent).toBe("暂无 AI 调用记录，使用后这里会显示每天的用量");
  });

  it("shows a skeleton while loading and an error with a retry of its own", () => {
    const loading = mount({ pending: true, response: undefined });
    expect(screen.getByTestId("usage-heatmap-skeleton").getAttribute("aria-busy")).toBe("true");
    expect(screen.queryByRole("grid")).toBeNull();
    loading.view.unmount();
    const failing = mount({ failed: true, response: undefined });
    const error = screen.getByTestId("usage-heatmap-error");
    expect(error.textContent).toContain("用量热力图读取失败");
    fireEvent.click(within(error).getByRole("button", { name: "重试" }));
    expect(failing.onRetry).toHaveBeenCalledTimes(1);
  });
});

describe("the tooltip of a day", () => {
  it("writes the date and only what is known and not zero", () => {
    const t = i18next.t.bind(i18next);
    const start = beijing(2026, 11, 6);
    expect(heatmapDayText(start, { requests: 8, llmTokens: "41234", audioMs: "180000", cost: "0.12" }, "CNY", t)).toBe(
      "2026 年 11 月 6 日 周五 · 8 次调用 · LLM 4.1 万 tokens · 音频 3 分钟 · 已计价部分 ¥0.12",
    );
    expect(heatmapDayText(start, { requests: 2, llmTokens: "0", audioMs: "180000", cost: "0" }, "CNY", t)).toBe("2026 年 11 月 6 日 周五 · 2 次调用 · 音频 3 分钟");
    expect(heatmapDayText(start, { requests: 0, llmTokens: "0", audioMs: "0", cost: "0" }, "USD", t)).toBe("2026 年 11 月 6 日 周五 · 没有调用");
    expect(heatmapDayText(start, undefined, "CNY", t)).toBe("2026 年 11 月 6 日 周五");
  });

  it("opens on hover with the day's numbers, leaving out what the day did not have", async () => {
    mount();
    fireEvent.pointerOver(cellOf("2026-06-15"));
    const text = await tooltipText();
    // A card: the date, then a label and a value per row, never one long sentence.
    expect(text).toBe("2026 年 6 月 15 日 周一调用1 次音频3 分钟");
    expect(text).not.toContain("LLM");
    expect(text).not.toContain("已计价费用");
    fireEvent.pointerLeave(screen.getByRole("grid"));
    await waitFor(() => expect(screen.queryByTestId("usage-heatmap-tooltip")).toBeNull());
  });

  it("opens on keyboard focus too, and the square's accessible name says the same", async () => {
    mount();
    const today = cellOf("2026-11-06");
    act(() => today.focus());
    const text = await tooltipText();
    expect(text.startsWith("2026 年 11 月 6 日 周五调用")).toBe(true);
    expect(text).toContain("已计价费用¥");
    // The name is the same facts as one sentence, which a screen reader reads in one go.
    const name = today.getAttribute("aria-label") ?? "";
    expect(name.startsWith("2026 年 11 月 6 日 周五 · ")).toBe(true);
    expect(name).toContain("已计价部分 ¥");
  });
});

describe("the keyboard", () => {
  it("has one tab stop, today, and moves it with the arrows, Home, End and the page keys", () => {
    mount();
    const stops = screen.getAllByTestId("usage-heatmap-cell").filter((cell) => cell.tabIndex === 0);
    expect(stops.map((cell) => cell.getAttribute("data-date"))).toEqual(["2026-11-06"]);
    const grid = screen.getByRole("grid");
    act(() => cellOf("2026-11-06").focus());
    const press = (key: string): string => {
      fireEvent.keyDown(document.activeElement as Element, { key });
      return (document.activeElement as HTMLElement).getAttribute("data-date") ?? "";
    };
    expect(press("ArrowLeft")).toBe("2026-10-30");
    expect(press("ArrowUp")).toBe("2026-10-29");
    expect(press("ArrowDown")).toBe("2026-10-30");
    expect(press("ArrowRight")).toBe("2026-11-06");
    expect(press("ArrowRight")).toBe("2026-11-06");
    expect(press("PageUp")).toBe("2026-10-09");
    expect(press("PageDown")).toBe("2026-11-06");
    expect(press("Home")).toBe("2025-11-07");
    expect(press("End")).toBe("2026-11-06");
    expect(grid.querySelectorAll('[tabindex="0"]')).toHaveLength(1);
  });

  it("opens the focused day with Enter or Space, and a clicked day", () => {
    const { onOpenDay } = mount();
    act(() => cellOf("2026-11-05").focus());
    fireEvent.keyDown(document.activeElement as Element, { key: "Enter" });
    expect(onOpenDay).toHaveBeenLastCalledWith(beijing(2026, 11, 5));
    fireEvent.keyDown(document.activeElement as Element, { key: "ArrowUp" });
    fireEvent.keyDown(document.activeElement as Element, { key: " " });
    expect(onOpenDay).toHaveBeenLastCalledWith(beijing(2026, 11, 4));
    fireEvent.click(cellOf("2026-03-03"));
    expect(onOpenDay).toHaveBeenLastCalledWith(beijing(2026, 3, 3));
    expect(onOpenDay).toHaveBeenCalledTimes(3);
  });

  it("marks the opened day apart from the focus, and starts the tab stop there", () => {
    mount({ selectedDay: beijing(2026, 10, 21) });
    const selected = cellOf("2026-10-21");
    expect(selected.getAttribute("aria-selected")).toBe("true");
    expect(selected.className).toContain("ring-ink");
    expect(selected.className).toContain("focus-visible:outline-accent");
    expect(selected.tabIndex).toBe(0);
    expect(screen.getAllByRole("gridcell", { selected: true })).toHaveLength(1);
  });
});

describe("while the previous answer stands in", () => {
  it("is dimmed and opens nothing", () => {
    const { onOpenDay } = mount({ stale: true });
    const grid = screen.getByRole("grid");
    expect(grid.getAttribute("aria-busy")).toBe("true");
    expect(grid.parentElement?.className).toContain("opacity-60");
    fireEvent.click(cellOf("2026-11-05"));
    act(() => cellOf("2026-11-05").focus());
    fireEvent.keyDown(document.activeElement as Element, { key: "Enter" });
    expect(onOpenDay).not.toHaveBeenCalled();
  });
});

describe("the date field", () => {
  it("opens with today, capped at today, submits a day like a square and gives focus back", async () => {
    const { onOpenDay } = mount();
    const trigger = screen.getByTestId("usage-heatmap-by-date");
    expect(trigger.className).toContain("h-7");
    fireEvent.click(trigger);
    const input = (await screen.findByTestId("usage-heatmap-date-input")) as HTMLInputElement;
    expect(input.type).toBe("date");
    expect(input.max).toBe("2026-11-06");
    expect(input.value).toBe("2026-11-06");
    expect(screen.getByLabelText("选择日期")).toBe(input);
    fireEvent.change(input, { target: { value: "2026-11-07" } });
    expect((screen.getByTestId("usage-heatmap-date-submit") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(input, { target: { value: "2026-02-14" } });
    expect((screen.getByTestId("usage-heatmap-date-submit") as HTMLButtonElement).disabled).toBe(false);
    fireEvent.submit(input.form as HTMLFormElement);
    expect(onOpenDay).toHaveBeenCalledWith(beijing(2026, 2, 14));
    await waitFor(() => expect(screen.queryByTestId("usage-heatmap-date-popover")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("starts at the opened day when there is one", async () => {
    mount({ selectedDay: beijing(2026, 10, 21) });
    fireEvent.click(screen.getByTestId("usage-heatmap-by-date"));
    expect(((await screen.findByTestId("usage-heatmap-date-input")) as HTMLInputElement).value).toBe("2026-10-21");
  });
});
