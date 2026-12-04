import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { THEMES, type Theme } from "../../src/shared/dto/settings.ts";
import { encodeModelKey } from "../../src/shared/dto/usage-analytics.ts";
import { beijing, SCENARIO_NOW } from "../fixtures/usage/builders.ts";
import { usageReply } from "../fixtures/usage/handler.ts";
import { SCENARIOS, type ScenarioId } from "../fixtures/usage/scenarios.ts";
import { installMockBackend } from "./mock-backend.ts";
import { installUsageMock, setSidebarWidth, setTheme } from "./mock-usage.ts";

/*
 * The AI usage page against fixture scenarios: layout and behaviour checks, and, when
 * AMBER_USAGE_SCREENSHOTS names a directory, a screenshot of every scenario for review.
 */

const SCREENSHOT_DIR = process.env["AMBER_USAGE_SCREENSHOTS"];
const TALL_VIEWPORT_HEIGHT = 1700;
const TOLERANCE_PX = 1.5;

async function open(page: Page, path: string, scenario: ScenarioId = "main", options: { width?: number; sidebar?: number; theme?: Theme } = {}): Promise<void> {
  await page.setViewportSize({ width: options.width ?? 1280, height: 900 });
  await installMockBackend(page);
  await installUsageMock(page, scenario);
  if (options.sidebar !== undefined) await setSidebarWidth(page, options.sidebar);
  if (options.theme !== undefined) await setTheme(page, options.theme);
  await page.goto(path);
}

async function box(locator: Locator): Promise<{ x: number; y: number; width: number; height: number }> {
  const found = await locator.boundingBox();
  if (found === null) throw new Error("element has no box");
  return found;
}

const ready = (page: Page): Locator => page.getByTestId("usage-summary-grid");

test("the toolbar is one row: credential, model, currency, then the range at the far right", async ({ page }) => {
  const problems: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(message.text());
  });
  page.on("pageerror", (error) => problems.push(error.message));
  await open(page, "/usage");
  await expect(ready(page)).toBeVisible();
  const credential = await box(page.getByTestId("usage-credential"));
  const model = await box(page.getByTestId("usage-model"));
  const currency = await box(page.getByTestId("usage-currency"));
  const range = await box(page.getByTestId("usage-range"));
  const toolbar = await box(page.getByTestId("usage-toolbar"));
  expect(credential.x).toBeLessThan(model.x);
  expect(model.x).toBeLessThan(currency.x);
  expect(currency.x + currency.width).toBeLessThan(range.x);
  for (const control of [credential, model, currency]) expect(Math.abs(control.y + control.height / 2 - (range.y + range.height / 2))).toBeLessThan(TOLERANCE_PX);
  expect(Math.abs(range.x + range.width - (toolbar.x + toolbar.width))).toBeLessThan(TOLERANCE_PX);
  // The page's own controls use menus; the pager below the content is the shared one.
  await expect(page.locator('[data-testid="usage-toolbar"] select, [data-testid="usage-analysis"] select, [data-testid="usage-records"] select')).toHaveCount(0);
  expect(problems).toEqual([]);
});

test("a long chosen model truncates itself while the credential label stays whole and the toolbar keeps one row", async ({ page }) => {
  await open(page, "/usage", "long-names", { width: 1280 });
  await expect(ready(page)).toBeVisible();
  await page.getByTestId("usage-model").click();
  await page.getByRole("menuitemradio", { name: "gpt-5.6-sol-2026-10-31-preview-high-reasoning-long-context" }).click();
  await expect(page.getByTestId("usage-clear-filters")).toBeVisible();
  const credential = page.getByTestId("usage-credential");
  const label = credential.locator("span").first();
  await expect(label).toHaveText("凭据：全部");
  expect(await label.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  const model = page.getByTestId("usage-model");
  expect(await model.locator("span").first().evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
  const tops = [await box(credential), await box(model), await box(page.getByTestId("usage-currency")), await box(page.getByTestId("usage-clear-filters")), await box(page.getByTestId("usage-range"))].map(
    (found) => found.y + found.height / 2,
  );
  for (const top of tops) expect(Math.abs(top - (tops[0] as number))).toBeLessThan(TOLERANCE_PX);
});

test("a narrow container puts the range alone on a second row, still at the right", async ({ page }) => {
  await open(page, "/usage", "main", { width: 768, sidebar: 400 });
  await expect(ready(page)).toBeVisible();
  const currency = await box(page.getByTestId("usage-currency"));
  const range = await box(page.getByTestId("usage-range"));
  const toolbar = await box(page.getByTestId("usage-toolbar"));
  expect(range.y).toBeGreaterThan(currency.y + currency.height - TOLERANCE_PX);
  expect(Math.abs(range.x + range.width - (toolbar.x + toolbar.width))).toBeLessThan(TOLERANCE_PX);
  await expect(page.getByTestId("usage-toolbar")).toHaveAttribute("data-layout", "narrow");
});

test("the toolbar stays under the header while the page scrolls, and shows a line once content passes beneath it", async ({ page }) => {
  await open(page, "/usage?pageSize=50");
  await expect(ready(page)).toBeVisible();
  const before = await box(page.getByTestId("usage-toolbar"));
  await expect(page.getByTestId("usage-sticky")).toHaveClass(/border-transparent/);
  await page.getByTestId("usage-scroll").evaluate((element) => element.scrollTo({ top: 500 }));
  await expect(page.getByTestId("usage-sticky")).toHaveClass(/border-line/);
  const after = await box(page.getByTestId("usage-toolbar"));
  expect(Math.abs(after.y - before.y)).toBeLessThan(TOLERANCE_PX);
});

test("the three summary columns share row baselines", async ({ page }) => {
  await open(page, "/usage");
  await expect(ready(page)).toBeVisible();
  for (const row of ["label", "main", "bar", "caption", "extra"]) {
    const tops = await Promise.all(["cost", "calls", "usage"].map(async (column) => (await box(page.getByTestId(`usage-summary-${column}-${row}`))).y));
    expect(Math.max(...tops) - Math.min(...tops), `row ${row}`).toBeLessThan(TOLERANCE_PX);
  }
  const widths = await Promise.all(["cost", "calls", "usage"].map(async (column) => (await box(page.getByTestId(`usage-summary-${column}-main`))).width));
  expect(Math.max(...widths) - Math.min(...widths)).toBeLessThan(TOLERANCE_PX);
});

test("a record expands into its calls on the parent's columns, with the accent bar", async ({ page }) => {
  await open(page, "/usage");
  const first = page.getByTestId("usage-record-row").first();
  await expect(first).toBeVisible();
  const toggle = first.getByTestId("usage-record-toggle");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.focus();
  await page.keyboard.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  const calls = page.getByTestId("usage-call-row");
  await expect(calls.first()).toBeVisible();
  const parentCells = await first.locator("td").all();
  const childCells = await calls.first().locator("td").all();
  expect(childCells).toHaveLength(parentCells.length);
  for (const [index, parentCell] of parentCells.entries()) {
    const parent = await box(parentCell);
    const child = await box(childCells[index] as Locator);
    expect(Math.abs(parent.x - child.x), `column ${index} left`).toBeLessThan(TOLERANCE_PX);
    expect(Math.abs(parent.width - child.width), `column ${index} width`).toBeLessThan(TOLERANCE_PX);
  }
  await page.keyboard.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(calls).toHaveCount(0);
});

for (const layout of [{ name: "wide", width: 1280, sidebar: undefined }, { name: "narrow", width: 768, sidebar: 400 }] as const) {
  test(`${layout.name}: the span stays in the time column, and a call's usage parts fit its own row`, async ({ page }) => {
    await open(page, "/usage", "main", { width: layout.width, ...(layout.sidebar === undefined ? {} : { sidebar: layout.sidebar }) });
    const record = page.getByTestId("usage-record-row").nth(1);
    await expect(record).toBeVisible();
    const span = await box(record.getByTestId("usage-record-span"));
    const timeCell = await box(record.locator("td").first());
    expect(span.x + span.width).toBeLessThan(timeCell.x + timeCell.width + TOLERANCE_PX);
    await record.getByTestId("usage-record-toggle").click();
    const calls = page.getByTestId("usage-call-row");
    await expect(page.getByTestId("usage-call-detail").first()).toBeVisible();
    const boxes = await Promise.all((await calls.all()).map((call) => box(call)));
    // Rows follow one another without overlapping, and a wide row keeps its height with the second line.
    for (const [index, current] of boxes.entries()) {
      const next = boxes[index + 1];
      if (next !== undefined) expect(current.y + current.height).toBeLessThan(next.y + TOLERANCE_PX);
      if (layout.name === "wide") expect(current.height).toBeLessThan(48 + TOLERANCE_PX);
    }
    for (const call of await calls.all()) {
      const detail = call.getByTestId("usage-call-detail");
      if ((await detail.count()) === 0) continue;
      const row = await box(call);
      const line = await box(detail);
      expect(line.y + line.height).toBeLessThan(row.y + row.height + TOLERANCE_PX);
    }
    // Text kept for screen readers stays inside the table: the page itself never grows a scrollbar.
    const extent = await page.evaluate(() => ({ height: document.scrollingElement?.scrollHeight ?? 0, viewport: window.innerHeight }));
    expect(extent.height).toBeLessThanOrEqual(extent.viewport);
  });
}

test("every state in the address is restored on load", async ({ page }) => {
  const model = encodeModelKey(["llm", "relay", "claude-sonnet-4-5"]);
  await open(page, `/usage?range=30d&currency=USD&view=models&granularity=day&model=${model}`);
  await expect(ready(page)).toBeVisible();
  await expect(page.getByTestId("usage-range").getByRole("radio", { name: "30 天" })).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("usage-currency")).toContainText("美元");
  await expect(page.getByTestId("usage-model")).toContainText("claude-sonnet-4-5");
  await expect(page.getByTestId("usage-tab-models")).toHaveAttribute("data-state", "active");
  await expect(page.getByTestId("usage-model-row")).toHaveCount(1);
});

test("clicking a bar opens it in finer buckets with a breadcrumb back", async ({ page }) => {
  await open(page, "/usage?range=30d&granularity=day");
  const marks = page.locator('[data-testid="usage-bar"] path');
  await expect(marks.first()).toBeVisible();
  const mark = await box(marks.last());
  await page.mouse.click(mark.x + mark.width / 2, mark.y + mark.height / 2);
  await expect(page).toHaveURL(/range=custom/);
  await expect(page).toHaveURL(/granularity=hour/);
  await expect(page.getByTestId("usage-breadcrumb")).toBeVisible();
  await page.getByTestId("usage-breadcrumb-back").click();
  await expect(page.getByTestId("usage-breadcrumb")).toHaveCount(1);
});

test("the chart follows the keyboard and its table shows the same totals", async ({ page }) => {
  await open(page, "/usage?range=30d&granularity=day");
  const chart = page.getByTestId("usage-chart");
  await chart.focus();
  await page.keyboard.press("ArrowLeft");
  await expect(page.getByTestId("usage-tooltip")).toBeVisible();
  await page.getByTestId("usage-table-toggle").click();
  const rows = page.getByTestId("usage-trend-row");
  await expect(rows.first()).toBeVisible();
  await expect(page.getByTestId("usage-trend-total").first()).not.toBeEmpty();
});

test("the basis popover opens from the header and closes with Escape", async ({ page }) => {
  await open(page, "/usage");
  await page.getByTestId("usage-basis-button").click();
  await expect(page.getByTestId("usage-basis")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("usage-basis")).toHaveCount(0);
  await expect(page.getByTestId("usage-basis-button")).toBeFocused();
});

test("an empty range is one line, and a failing server offers a retry", async ({ page }) => {
  await open(page, "/usage", "empty");
  await expect(page.getByTestId("usage-empty")).toContainText("所选时间内没有 AI 调用");
});

test("a failing server shows the error with a retry", async ({ page }) => {
  await open(page, "/usage", "error");
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.getByRole("button", { name: "重试" })).toBeVisible();
});

// Heat map --------------------------------------------------------------------------------------

/** The page at the scenarios' own "now", so the heat map's year ends on the fixture's last day. */
async function openAtScenarioNow(page: Page, path: string, scenario: ScenarioId, options: { width?: number; sidebar?: number; theme?: Theme } = {}): Promise<void> {
  await page.clock.setFixedTime(SCENARIO_NOW);
  await open(page, path, scenario, options);
}

const heatmapCell = (page: Page, date: string): Locator => page.locator(`[data-testid="usage-heatmap-cell"][data-date="${date}"]`);
const scroller = (page: Page): Locator => page.getByTestId("usage-heatmap-scroller");

async function scrollState(page: Page): Promise<{ left: number; max: number }> {
  return scroller(page).evaluate((element) => ({ left: element.scrollLeft, max: element.scrollWidth - element.clientWidth }));
}

for (const theme of THEMES) {
  test(`the heat map sits between the summary and the analysis with its own colour steps · ${theme}`, async ({ page }) => {
    await openAtScenarioNow(page, "/usage", "year", { theme });
    await expect(page.getByTestId("usage-heatmap-grid")).toBeVisible();
    await expect(page.getByTestId("usage-analysis")).toBeVisible();
    const summary = await box(page.getByTestId("usage-summary"));
    const heat = await box(page.getByTestId("usage-heatmap"));
    const analysis = await box(page.getByTestId("usage-analysis"));
    expect(heat.y).toBeGreaterThan(summary.y + summary.height - TOLERANCE_PX);
    expect(analysis.y).toBeGreaterThan(heat.y + heat.height - TOLERANCE_PX);
    // A desktop width fits all 53 weeks without scrolling.
    const state = await scrollState(page);
    expect(state.max).toBeLessThanOrEqual(0);
    // Each level paints its own theme colour, and the five steps are distinct.
    const colours = await page.evaluate(() => {
      const styles = getComputedStyle(document.documentElement);
      return [0, 1, 2, 3, 4].map((level) => styles.getPropertyValue(`--usage-heat-${level}`).trim());
    });
    expect(new Set(colours).size).toBe(5);
    for (const level of [0, 1, 2, 3, 4]) {
      const cell = page.locator(`[data-testid="usage-heatmap-cell"][data-level="${level}"]`).first();
      await expect(cell).toBeVisible();
      const painted = await cell.evaluate((element) => getComputedStyle(element).backgroundColor);
      const expected = await page.evaluate((hex) => {
        const probe = document.createElement("span");
        probe.style.background = hex;
        document.body.append(probe);
        const value = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return value;
      }, colours[level] as string);
      expect(painted, `level ${level}`).toBe(expected);
    }
    await shoot(page, `heatmap-1280-${theme}`);
  });
}

test("the heat map's squares grow with the card and stay square, from 6 to 28 px, spanning the card without a scroll bar", async ({ page }) => {
  for (const [width, sidebar] of [[1920, 240], [1600, 240], [1280, 240], [1024, 240]] as const) {
    await openAtScenarioNow(page, "/usage", "year", { width, sidebar });
    const cell = await box(heatmapCell(page, "2026-11-06"));
    expect(Math.abs(cell.width - cell.height)).toBeLessThan(TOLERANCE_PX);
    expect(cell.width).toBeGreaterThanOrEqual(6 - TOLERANCE_PX);
    expect(cell.width).toBeLessThanOrEqual(28 + TOLERANCE_PX);
    const next = await box(heatmapCell(page, "2026-10-30"));
    const gap = cell.width >= 20 - TOLERANCE_PX ? 4 : cell.width >= 10 - TOLERANCE_PX ? 3 : 2;
    const pitch = cell.width + gap;
    expect(Math.abs(cell.x - next.x - pitch)).toBeLessThan(TOLERANCE_PX);
    // No wide empty strip beside the year: what is left over is less than one column, split evenly.
    const card = await box(page.getByTestId("usage-heatmap"));
    const grid = await box(page.getByTestId("usage-heatmap-grid"));
    const labels = await box(page.getByTestId("usage-heatmap-weekdays"));
    const left = labels.x - card.x;
    const right = card.x + card.width - (grid.x + grid.width);
    expect(right - left).toBeLessThan(pitch + TOLERANCE_PX);
    const overflow = await scroller(page).evaluate((element) => element.scrollWidth - element.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
  }
});

test("a narrow card scrolls the weeks inside it: newest first, the weekday labels outside, the user's place kept", async ({ page }) => {
  await openAtScenarioNow(page, "/usage", "year", { width: 768, sidebar: 400 });
  await expect(page.getByTestId("usage-heatmap-grid")).toBeVisible();
  const initial = await scrollState(page);
  expect(initial.max).toBeGreaterThan(0);
  expect(initial.left).toBeGreaterThanOrEqual(initial.max - 1);
  await expect(heatmapCell(page, "2026-11-06")).toBeInViewport();
  const labels = await box(page.getByTestId("usage-heatmap-weekdays"));
  const area = await box(scroller(page));
  expect(labels.x + labels.width).toBeLessThanOrEqual(area.x + TOLERANCE_PX);

  // The user scrolls back in time; re-renders (a hover, the table view, the simulation) leave it there.
  await scroller(page).evaluate((element) => element.scrollTo({ left: 120 }));
  await expect.poll(async () => (await scrollState(page)).left).toBe(120);
  await heatmapCell(page, "2026-02-18").hover();
  await expect(page.getByTestId("usage-heatmap-tooltip").first()).toBeVisible();
  await page.getByTestId("usage-table-toggle").click();
  await page.getByTestId("usage-range").getByRole("radio", { name: "30 天" }).click();
  await expect(page).toHaveURL(/range=30d/);
  await expect(page.getByTestId("usage-summary-grid")).toBeVisible();
  expect((await scrollState(page)).left).toBe(120);
  const stayed = await box(page.getByTestId("usage-heatmap-weekdays"));
  expect(Math.abs(stayed.x - labels.x)).toBeLessThan(TOLERANCE_PX);

  // Folding and unfolding the sidebar keeps the weeks in view.
  await page.getByTestId("sidebar").getByRole("button", { name: "折叠侧栏" }).click();
  await expect.poll(async () => (await box(scroller(page))).width).toBeGreaterThan(area.width + 50);
  // A wider scroller may have less room to scroll; it then rests at its end, as near as it can get.
  const folded = await scrollState(page);
  expect(folded.left).toBe(Math.min(120, folded.max));
  await page.getByRole("button", { name: "展开侧栏" }).click();
  await expect.poll(async () => (await box(scroller(page))).width).toBeLessThan(area.width + TOLERANCE_PX);
  expect((await scrollState(page)).left).toBe(120);
});

test("a new Beijing day redraws the heat map without moving the weeks the user is looking at", async ({ page }) => {
  await page.clock.setFixedTime(beijing(2026, 11, 8, 23, 59));
  await open(page, "/usage", "year", { width: 768, sidebar: 400 });
  await expect(heatmapCell(page, "2026-11-08")).toBeVisible();
  await expect(heatmapCell(page, "2026-11-09")).toHaveCount(0);
  // Smaller squares leave less to scroll at this width: stop part-way, short of the end.
  await scroller(page).evaluate((element) => element.scrollTo({ left: 100 }));
  await expect.poll(async () => (await scrollState(page)).left).toBe(100);
  const watched = heatmapCell(page, "2026-03-04");
  const before = await box(watched);
  // Past midnight, the page is shown again: the window moves on to the new week.
  await page.clock.setFixedTime(beijing(2026, 11, 9, 0, 1));
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(heatmapCell(page, "2026-11-09")).toHaveCount(1);
  await expect(heatmapCell(page, "2025-11-03")).toHaveCount(0);
  const after = await box(watched);
  expect(Math.abs(after.x - before.x)).toBeLessThan(TOLERANCE_PX);
});

test("the keyboard moves through the heat map, scrolls a square into view and the tooltip is never clipped", async ({ page }) => {
  await openAtScenarioNow(page, "/usage", "year", { width: 768, sidebar: 400 });
  const today = heatmapCell(page, "2026-11-06");
  await expect(today).toHaveAttribute("tabindex", "0");
  await today.focus();
  const tooltip = page.getByTestId("usage-heatmap-tooltip").first();
  await expect(tooltip).toContainText("2026 年 11 月 6 日 周五");
  await page.keyboard.press("Home");
  const first = heatmapCell(page, "2025-11-07");
  await expect(first).toBeFocused();
  await expect(first).toBeInViewport();
  expect((await scrollState(page)).left).toBeLessThan(10);
  await expect(tooltip).toContainText("2025 年 11 月 7 日 周五");
  // The tooltip is portalled: outside the scroller, inside the window, never cut off by the card.
  expect(await tooltip.evaluate((element) => element.closest('[data-testid="usage-heatmap-scroller"]') === null)).toBe(true);
  const tip = await box(tooltip);
  const viewport = page.viewportSize() as { width: number; height: number };
  expect(tip.x).toBeGreaterThanOrEqual(0);
  expect(tip.x + tip.width).toBeLessThanOrEqual(viewport.width);
  await page.keyboard.press("End");
  await expect(today).toBeFocused();
  await expect(today).toBeInViewport();
  await page.keyboard.press("PageUp");
  await expect(heatmapCell(page, "2026-10-09")).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(heatmapCell(page, "2026-10-10")).toBeFocused();
  // Focus and selection look different: the focus ring is an outline, the opened day a ring.
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/granularity=hour/);
  const opened = heatmapCell(page, "2026-10-10");
  await expect(opened).toHaveAttribute("aria-selected", "true");
  await expect(opened).toBeFocused();
  const look = await opened.evaluate((element) => ({ outline: getComputedStyle(element).outlineStyle, shadow: getComputedStyle(element).boxShadow }));
  expect(look.shadow).not.toBe("none");
  expect(look.outline).not.toBe("none");
});

test("a click on a day opens its hourly trend; the breadcrumb climbs and Back returns to before the click", async ({ page }) => {
  await openAtScenarioNow(page, "/usage?range=30d&view=models", "year");
  await expect(page.getByTestId("usage-model-row").first()).toBeVisible();
  await expect(page).toHaveURL(/currency=CNY/);
  const before = page.url();
  await heatmapCell(page, "2026-11-05").click();
  await expect(page).toHaveURL(new RegExp(`from=${beijing(2026, 11, 5)}&to=${beijing(2026, 11, 6)}`));
  await expect(page).toHaveURL(/range=custom/);
  await expect(page).toHaveURL(/granularity=hour/);
  expect(page.url()).not.toContain("view=models");
  await expect(page.getByTestId("usage-tab-trend")).toHaveAttribute("data-state", "active");
  await expect(page.getByTestId("usage-breadcrumb")).toContainText("11-05");
  await page.getByTestId("usage-breadcrumb-back").click();
  await expect(page).toHaveURL(/granularity=day/);
  await page.goBack();
  await expect(page).toHaveURL(/granularity=hour/);
  await page.goBack();
  expect(page.url()).toBe(before);
  await expect(page.getByTestId("usage-tab-models")).toHaveAttribute("data-state", "active");
});

test("按日期查看 opens any day up to today with Enter and hands the focus back", async ({ page }) => {
  await openAtScenarioNow(page, "/usage", "year");
  const trigger = page.getByTestId("usage-heatmap-by-date");
  await expect(trigger).toBeVisible();
  expect((await box(trigger)).height).toBeLessThanOrEqual(28 + TOLERANCE_PX);
  await trigger.click();
  const input = page.getByTestId("usage-heatmap-date-input");
  await expect(input).toBeFocused();
  await expect(input).toHaveAttribute("max", "2026-11-06");
  await input.fill("2026-10-21");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`from=${beijing(2026, 10, 21)}&to=${beijing(2026, 10, 22)}`));
  await expect(page.getByTestId("usage-heatmap-date-popover")).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(heatmapCell(page, "2026-10-21")).toHaveAttribute("aria-selected", "true");
});

test("the heat map fails on its own, beside a working summary, and retries on its own", async ({ page }) => {
  await page.clock.setFixedTime(SCENARIO_NOW);
  await page.setViewportSize({ width: 1280, height: 900 });
  await installMockBackend(page);
  const scenario = SCENARIOS.year();
  let failHeatmap = true;
  await page.route("**/api/usage/**", async (route) => {
    const url = new URL(route.request().url());
    const reply = usageReply(scenario, `${url.pathname}${url.search}`);
    if (reply === undefined) return route.fallback();
    const heat = url.pathname.endsWith("/summary") && url.searchParams.get("granularity") === "day" && url.searchParams.get("range") === "custom";
    if (heat && failHeatmap) return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { class: "internal", code: "internal", retryDisposition: "never", userMessage: "" } }) });
    return route.fulfill({ status: reply.status, contentType: "application/json", body: JSON.stringify(reply.body) });
  });
  await page.goto("/usage");
  const error = page.getByTestId("usage-heatmap-error");
  await expect(error).toBeVisible();
  await expect(page.getByTestId("usage-summary-grid")).toBeVisible();
  failHeatmap = false;
  await error.getByRole("button", { name: "重试" }).click();
  await expect(page.getByTestId("usage-heatmap-grid")).toBeVisible();
});

// Screenshots -----------------------------------------------------------------------------------

async function shoot(page: Page, name: string): Promise<void> {
  if (SCREENSHOT_DIR === undefined) return;
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(SCREENSHOT_DIR, `${name}.png`) });
}

async function settle(page: Page, scenario: ScenarioId, options: { chart?: boolean } = {}): Promise<void> {
  if (scenario === "loading") {
    await expect(page.getByTestId("usage-summary-skeleton")).toBeVisible();
    return;
  }
  if (scenario === "error") {
    await expect(page.getByRole("alert")).toBeVisible();
    return;
  }
  await expect(page.getByTestId(scenario === "empty" ? "usage-empty" : "usage-summary-grid")).toBeVisible();
  if (scenario !== "empty" && options.chart !== false) await expect(page.locator('[data-testid="usage-bar"] path').first()).toBeVisible();
}

test.describe("screenshots", () => {
  test.skip(SCREENSHOT_DIR === undefined, "set AMBER_USAGE_SCREENSHOTS to a directory to write the review screenshots");

  for (const theme of THEMES) {
    for (const width of [1280, 1024, 768]) {
      for (const sidebar of [240, 400]) {
        test(`main · ${width} · sidebar ${sidebar} · ${theme}`, async ({ page }) => {
          await open(page, "/usage", "main", { width, sidebar, theme });
          await page.setViewportSize({ width, height: TALL_VIEWPORT_HEIGHT });
          await settle(page, "main");
          await shoot(page, `main-${width}-sb${sidebar}-${theme}`);
        });
      }
    }
  }

  for (const scenario of Object.keys(SCENARIOS) as ScenarioId[]) {
    if (scenario === "main") continue;
    for (const width of [1280, 768]) {
      test(`${scenario} · ${width} · light`, async ({ page }) => {
        await open(page, "/usage", scenario, { width });
        await page.setViewportSize({ width, height: TALL_VIEWPORT_HEIGHT });
        await settle(page, scenario);
        await shoot(page, `${scenario}-${width}-light`);
      });
    }
  }

  test("main · by-model view and cost details · 1280 · light", async ({ page }) => {
    await open(page, "/usage?view=models", "main");
    await page.setViewportSize({ width: 1280, height: TALL_VIEWPORT_HEIGHT });
    await settle(page, "main", { chart: false });
    await shoot(page, "main-models-1280-light");
    await page.getByTestId("usage-cost-detail-button").click();
    // The switch is a visually hidden check box under its drawn track, which takes the pointer.
    await page.getByTestId("usage-simulate").click({ force: true });
    await expect(page.getByTestId("usage-simulated")).toBeVisible();
    await shoot(page, "main-cost-detail-1280-light");
  });

  test("main · drilled into a day · 1280 · light", async ({ page }) => {
    await open(page, `/usage?range=custom&from=${beijing(2026, 11, 5)}&to=${beijing(2026, 11, 6)}&granularity=hour`, "main");
    await page.setViewportSize({ width: 1280, height: TALL_VIEWPORT_HEIGHT });
    await settle(page, "main");
    await shoot(page, "main-drilled-1280-light");
  });

  test("main · expanded record, table view and open menus · 1280 · light", async ({ page }) => {
    await open(page, "/usage", "main");
    await page.setViewportSize({ width: 1280, height: TALL_VIEWPORT_HEIGHT });
    await settle(page, "main");
    await page.getByTestId("usage-record-toggle").first().click();
    await page.getByTestId("usage-record-toggle").nth(1).click();
    await expect(page.getByTestId("usage-call-row").first()).toBeVisible();
    await shoot(page, "main-expanded-1280-light");
    await page.getByTestId("usage-table-toggle").click();
    await shoot(page, "main-table-1280-light");
    await page.getByTestId("usage-credential").click();
    await shoot(page, "main-credential-menu-1280-light");
    await page.keyboard.press("Escape");
    await page.getByTestId("usage-currency").click();
    await shoot(page, "main-currency-menu-1280-light");
  });

  test("deleted · second page · 1280 · light", async ({ page }) => {
    await open(page, "/usage?page=2", "deleted");
    await page.setViewportSize({ width: 1280, height: TALL_VIEWPORT_HEIGHT });
    await settle(page, "deleted", { chart: false });
    await shoot(page, "deleted-page2-1280-light");
  });

  test("main · tooltip over a bar · 1280 · light and dark", async ({ page }) => {
    await open(page, "/usage?range=30d&granularity=day", "main", { theme: "dark" });
    await page.setViewportSize({ width: 1280, height: TALL_VIEWPORT_HEIGHT });
    await settle(page, "main");
    const marks = page.locator('[data-testid="usage-bar"] path');
    const mark = await box(marks.nth(await marks.count() - 3));
    await page.mouse.move(mark.x + mark.width / 2, mark.y + mark.height / 2);
    await expect(page.getByTestId("usage-tooltip")).toBeVisible();
    await shoot(page, "main-tooltip-1280-dark");
  });

  test("library page for comparison of the pager · 1280 · light", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: TALL_VIEWPORT_HEIGHT });
    await installMockBackend(page, { libraryContents: 25 });
    await page.goto("/library");
    await expect(page.getByRole("navigation", { name: "分页" })).toBeVisible();
    await shoot(page, "compare-library-1280-light");
  });

  test("main · other currency selected · 1280 · light", async ({ page }) => {
    await open(page, "/usage?currency=USD", "main");
    await page.setViewportSize({ width: 1280, height: TALL_VIEWPORT_HEIGHT });
    await settle(page, "main", { chart: false });
    await shoot(page, "main-usd-1280-light");
  });
});
