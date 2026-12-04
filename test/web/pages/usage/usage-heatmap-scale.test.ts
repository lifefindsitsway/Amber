import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  beijingIsoDate,
  beijingWeekday,
  HEATMAP_CELL_MAX_PX,
  HEATMAP_CELL_MIN_PX,
  HEATMAP_GAP_PX,
  HEATMAP_WEEKS,
  heatmapCells,
  heatmapLayout,
  heatmapLevel,
  heatmapMonthLabels,
  heatmapMove,
  heatmapThresholds,
  heatmapWindow,
  MS_PER_DAY,
  parseBeijingIsoDate,
  spaceMonthLabels,
} from "../../../../src/web/pages/usage/usage-heatmap-scale.ts";
import { beijing } from "../../../fixtures/usage/builders.ts";

/** The window as the page computes it: from the clock, never from an argument the test fakes. */
function windowAt(moment: number) {
  vi.setSystemTime(moment);
  return heatmapWindow(Date.now());
}

const iso = (ms: number): string => beijingIsoDate(ms);

// The browser's own zone must not matter: run every case in UTC and in a zone far from Beijing.
describe.each(["UTC", "America/Los_Angeles"])("the 53-week window with TZ=%s", (zone) => {
  const original = process.env["TZ"];
  beforeEach(() => {
    process.env["TZ"] = zone;
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    process.env["TZ"] = original;
  });

  it("starts on the Monday 52 weeks before this week's and ends with today, exclusive of tomorrow", () => {
    const window = windowAt(beijing(2026, 11, 6, 10));
    expect(iso(window.from)).toBe("2025-11-03");
    expect(beijingWeekday(window.from)).toBe(0);
    expect(iso(window.today)).toBe("2026-11-06");
    expect(window.to).toBe(beijing(2026, 11, 7));
    const cells = heatmapCells(window);
    expect(cells).toHaveLength(52 * 7 + 5);
    expect(cells.at(-1)?.start).toBe(window.today);
    expect(Math.max(...cells.map((cell) => cell.week))).toBe(HEATMAP_WEEKS - 1);
    // Nothing after today is drawn: Saturday and Sunday of the current week are missing.
    expect(cells.filter((cell) => cell.week === HEATMAP_WEEKS - 1).map((cell) => cell.weekday)).toEqual([0, 1, 2, 3, 4]);
  });

  it("turns the day at Beijing midnight, not at the machine's", () => {
    const before = windowAt(beijing(2026, 11, 6, 23, 59, 59) + 999);
    const after = windowAt(beijing(2026, 11, 7));
    expect(iso(before.today)).toBe("2026-11-06");
    expect(iso(after.today)).toBe("2026-11-07");
    // 16:00 UTC: still the 6th for UTC, already the 7th in Beijing.
    expect(new Date(beijing(2026, 11, 7)).toISOString()).toBe("2026-11-06T16:00:00.000Z");
    expect(after.from).toBe(before.from);
    expect(heatmapCells(after)).toHaveLength(heatmapCells(before).length + 1);
  });

  it("moves a whole week from Sunday night to Monday morning", () => {
    const sunday = windowAt(beijing(2026, 11, 8, 23, 59));
    const monday = windowAt(beijing(2026, 11, 9, 0, 1));
    expect(heatmapCells(sunday)).toHaveLength(53 * 7);
    expect(heatmapCells(monday)).toHaveLength(52 * 7 + 1);
    expect(monday.from - sunday.from).toBe(7 * MS_PER_DAY);
    expect(heatmapCells(monday).at(-1)).toMatchObject({ week: HEATMAP_WEEKS - 1, weekday: 0 });
  });

  it("covers between 365 and 371 days whatever the weekday", () => {
    for (let day = 0; day < 7; day += 1) {
      const window = windowAt(beijing(2026, 11, 2 + day, 12));
      const days = (window.to - window.from) / MS_PER_DAY;
      expect(days).toBe(365 + day);
    }
  });

  it("crosses the new year in Beijing time and labels January of the new year", () => {
    const window = windowAt(beijing(2027, 1, 1, 0, 30));
    expect(iso(window.today)).toBe("2027-01-01");
    const labels = heatmapMonthLabels(window);
    const january = labels.find((label) => label.month === 1 && label.year === 2027);
    expect(january?.week).toBe(HEATMAP_WEEKS - 1);
    // The window starts on Monday 2025-12-29, so the January before is in it as well.
    expect(iso(window.from)).toBe("2025-12-29");
    expect(labels.filter((label) => label.month === 1).map((label) => label.year)).toEqual([2026, 2027]);
  });

  it("includes 29 February of a leap year and accepts it only then", () => {
    const window = windowAt(beijing(2028, 3, 1, 9));
    const dates = heatmapCells(window).map((cell) => iso(cell.start));
    expect(dates).toContain("2028-02-29");
    expect(dates.indexOf("2028-03-01") - dates.indexOf("2028-02-28")).toBe(2);
    expect(parseBeijingIsoDate("2028-02-29")).toBe(beijing(2028, 2, 29));
    expect(parseBeijingIsoDate("2027-02-29")).toBeUndefined();
    expect(parseBeijingIsoDate("2027-13-01")).toBeUndefined();
    expect(parseBeijingIsoDate("")).toBeUndefined();
  });

  it("puts a month label on each column holding a drawn 1st", () => {
    const window = windowAt(beijing(2026, 11, 6, 10));
    const labels = heatmapMonthLabels(window);
    expect(labels.map((label) => `${label.year}-${label.month}`)).toEqual([
      "2025-12",
      "2026-1",
      "2026-2",
      "2026-3",
      "2026-4",
      "2026-5",
      "2026-6",
      "2026-7",
      "2026-8",
      "2026-9",
      "2026-10",
      "2026-11",
    ]);
    const cells = heatmapCells(window);
    for (const label of labels) {
      expect(cells.some((cell) => cell.week === label.week && iso(cell.start).endsWith("-01"))).toBe(true);
    }
  });

  it("does not label a 1st that is still to come in the current week", () => {
    // Monday 30 November: the 1st of December is in this column but after today.
    const window = windowAt(beijing(2026, 11, 30, 10));
    expect(heatmapMonthLabels(window).some((label) => label.month === 12 && label.year === 2026)).toBe(false);
  });
});

describe("month label spacing", () => {
  it("drops a label fewer than three columns after the one before", () => {
    const labels = [
      { week: 0, month: 1, year: 2026 },
      { week: 2, month: 2, year: 2026 },
      { week: 3, month: 3, year: 2026 },
      { week: 7, month: 4, year: 2026 },
    ];
    expect(spaceMonthLabels(labels).map((label) => label.week)).toEqual([0, 3, 7]);
  });
});

describe("colour levels", () => {
  it("leaves every day at level 0 when nothing was called", () => {
    const thresholds = heatmapThresholds([0, 0, 0]);
    expect(thresholds).toEqual([]);
    expect([0, 0, 0].map((count) => heatmapLevel(count, thresholds))).toEqual([0, 0, 0]);
  });

  it("computes the bounds from active days only, so sparse use is not all dark", () => {
    const counts = [...Array<number>(360).fill(0), 1, 2, 3, 4];
    const thresholds = heatmapThresholds(counts);
    expect(thresholds).toEqual([1, 2, 3]);
    expect([1, 2, 3, 4].map((count) => heatmapLevel(count, thresholds))).toEqual([1, 2, 3, 4]);
  });

  it("puts every active day at level 1 when they are all the same", () => {
    const thresholds = heatmapThresholds([0, 5, 5, 0, 5]);
    expect(thresholds).toEqual([5]);
    expect(heatmapLevel(5, thresholds)).toBe(1);
    expect(heatmapLevel(0, thresholds)).toBe(0);
  });

  it("merges repeated bounds and never skips upward past the darkest level", () => {
    const thresholds = heatmapThresholds([1, 1, 1, 1, 2, 3]);
    expect(thresholds).toEqual([1, 2]);
    expect([1, 2, 3].map((count) => heatmapLevel(count, thresholds))).toEqual([1, 2, 3]);
    expect(heatmapLevel(1_000_000, [1, 2, 3])).toBe(4);
  });

  it("keeps one extreme day from flattening the rest", () => {
    const counts = [...Array.from({ length: 20 }, (_, index) => index + 1), 10_000];
    const thresholds = heatmapThresholds(counts);
    expect(heatmapLevel(10_000, thresholds)).toBe(4);
    const levels = new Set(counts.slice(0, 20).map((count) => heatmapLevel(count, thresholds)));
    expect([...levels].sort()).toEqual([1, 2, 3, 4]);
  });
});

describe("square size", () => {
  it("grows to the largest size on a wide card and stops there", () => {
    const layout = heatmapLayout(4000);
    expect(layout.cell).toBe(HEATMAP_CELL_MAX_PX);
    expect(layout.width).toBe(HEATMAP_WEEKS * layout.pitch - layout.gap);
    expect(layout.width).toBeLessThan(4000);
  });

  it("spans a wide card with large squares and a wider gap, leaving less than a column spare", () => {
    const available = 1430;
    const layout = heatmapLayout(available);
    expect(layout.cell).toBe(23);
    expect(layout.gap).toBe(4);
    expect(layout.width).toBeLessThanOrEqual(available);
    expect(available - layout.width).toBeLessThan(layout.pitch);
  });

  it("keeps the narrow gap for small squares", () => {
    const layout = heatmapLayout(53 * 15 - 3);
    expect(layout.gap).toBe(HEATMAP_GAP_PX);
    expect(layout.pitch).toBe(layout.cell + HEATMAP_GAP_PX);
  });

  it("fits the columns exactly in between", () => {
    const layout = heatmapLayout(53 * 15 - 3);
    expect(layout.cell).toBe(12);
    expect(layout.width).toBeLessThanOrEqual(53 * 15 - 3);
  });

  it("stops at the smallest size and lets the columns overflow", () => {
    const layout = heatmapLayout(400);
    expect(layout.cell).toBe(HEATMAP_CELL_MIN_PX);
    expect(layout.width).toBeGreaterThan(400);
  });
});

describe("keyboard moves", () => {
  // 369 days: the last column holds Monday to Friday.
  const count = 52 * 7 + 5;
  const last = count - 1;

  it("moves by a week sideways and by a day up and down, without wrapping", () => {
    expect(heatmapMove(100, "ArrowRight", count)).toBe(107);
    expect(heatmapMove(100, "ArrowLeft", count)).toBe(93);
    expect(heatmapMove(100, "ArrowDown", count)).toBe(101);
    expect(heatmapMove(100, "ArrowUp", count)).toBe(99);
    expect(heatmapMove(3, "ArrowLeft", count)).toBe(3);
    expect(heatmapMove(7, "ArrowUp", count)).toBe(7);
    expect(heatmapMove(6, "ArrowDown", count)).toBe(6);
    expect(heatmapMove(last, "ArrowDown", count)).toBe(last);
  });

  it("stops in the week before at a weekday still to come", () => {
    // Saturday of the week before the current one: the current week has no Saturday yet.
    const saturday = (52 - 1) * 7 + 5;
    expect(heatmapMove(saturday, "ArrowRight", count)).toBe(saturday);
    expect(heatmapMove(saturday, "End", count)).toBe(saturday);
    expect(heatmapMove(5, "End", count)).toBe(saturday);
  });

  it("goes to the ends of the row with Home and End", () => {
    expect(heatmapMove(100, "Home", count)).toBe(2);
    expect(heatmapMove(2, "End", count)).toBe(52 * 7 + 2);
    expect(heatmapMove(last, "Home", count)).toBe(4);
  });

  it("pages by four weeks, clamped to the row", () => {
    expect(heatmapMove(100, "PageUp", count)).toBe(72);
    expect(heatmapMove(100, "PageDown", count)).toBe(128);
    expect(heatmapMove(10, "PageUp", count)).toBe(3);
    expect(heatmapMove(last - 7, "PageDown", count)).toBe(last);
  });

  it("leaves other keys alone", () => {
    expect(heatmapMove(100, "a", count)).toBeUndefined();
    expect(heatmapMove(100, "Tab", count)).toBeUndefined();
  });
});
