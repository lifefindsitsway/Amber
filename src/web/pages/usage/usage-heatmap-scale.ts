/**
 * Pure geometry and colour steps of the usage heat map: a fixed year of Beijing-time days laid
 * out in Monday-first week columns, with labels for the months and five colour levels by the
 * number of calls. Everything is computed from a UTC+8 offset alone, never from the browser's
 * own time zone, so the map reads the same on every machine.
 */

const MS_PER_HOUR = 3_600_000;
export const MS_PER_DAY = 24 * MS_PER_HOUR;
/** Beijing has kept UTC+8 all year since 1991, so a fixed offset is exact for the dates shown. */
const BEIJING_OFFSET_MS = 8 * MS_PER_HOUR;
export const DAYS_PER_WEEK = 7;
/** Epoch day 0 (1970-01-01) was a Thursday, three days after a Monday. */
const DAYS_SINCE_MONDAY_AT_EPOCH = 3;

/** The map always shows this many week columns: the current week and the 52 before it. */
export const HEATMAP_WEEKS = 53;
/** A month label is left out when it would sit fewer columns than this after the previous one. */
export const HEATMAP_MONTH_LABEL_MIN_GAP = 3;
/** Colour levels of a day with calls; level 0 is a day without any. */
export const HEATMAP_LEVELS = 4;

/** Days since the epoch, counted in Beijing time. */
function beijingDayNumber(ms: number): number {
  return Math.floor((ms + BEIJING_OFFSET_MS) / MS_PER_DAY);
}

/** Midnight (Beijing time) of the day containing `ms`, as an instant. */
export function beijingDayStart(ms: number): number {
  return beijingDayNumber(ms) * MS_PER_DAY - BEIJING_OFFSET_MS;
}

/** 0 for Monday through 6 for Sunday, in Beijing time. */
export function beijingWeekday(ms: number): number {
  return (beijingDayNumber(ms) + DAYS_SINCE_MONDAY_AT_EPOCH) % DAYS_PER_WEEK;
}

/** Calendar fields of a Beijing day; months count from 1. */
export function beijingCalendar(ms: number): { year: number; month: number; day: number } {
  const shifted = new Date(ms + BEIJING_OFFSET_MS);
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate() };
}

/** The instant of Beijing midnight on a calendar date; months count from 1. */
export function beijingMidnight(year: number, month: number, day: number): number {
  return Date.UTC(year, month - 1, day) - BEIJING_OFFSET_MS;
}

/** `YYYY-MM-DD` of a Beijing day, the value format of a date input. */
export function beijingIsoDate(ms: number): string {
  const { year, month, day } = beijingCalendar(ms);
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** Beijing midnight of a `YYYY-MM-DD` date input value; `undefined` for anything else. */
export function parseBeijingIsoDate(value: string): number | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) return undefined;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const start = beijingMidnight(year, month, day);
  const back = beijingCalendar(start);
  // Rejects dates that roll over, such as 02-30.
  return back.year === year && back.month === month && back.day === day ? start : undefined;
}

export interface HeatmapWindow {
  /** Monday midnight 52 weeks before the current week's Monday: the first day drawn. */
  from: number;
  /** Midnight after today, exclusive, so nothing after today is asked for. */
  to: number;
  /** Midnight starting today. */
  today: number;
}

/** The half-open range the map covers at `now`: 365 to 371 whole Beijing days ending with today. */
export function heatmapWindow(now: number): HeatmapWindow {
  const today = beijingDayStart(now);
  const monday = today - beijingWeekday(now) * MS_PER_DAY;
  return { from: monday - (HEATMAP_WEEKS - 1) * DAYS_PER_WEEK * MS_PER_DAY, to: today + MS_PER_DAY, today };
}

export interface HeatmapCellPosition {
  /** Index of the day from the window's first Monday; also its key in the request's buckets. */
  index: number;
  start: number;
  /** Week column, 0 the oldest. */
  week: number;
  /** Row, 0 Monday through 6 Sunday. */
  weekday: number;
}

/** The days drawn, column by column; the current week stops at today. */
export function heatmapCells(window: HeatmapWindow): HeatmapCellPosition[] {
  const count = Math.round((window.to - window.from) / MS_PER_DAY);
  return Array.from({ length: count }, (_, index) => ({
    index,
    start: window.from + index * MS_PER_DAY,
    week: Math.floor(index / DAYS_PER_WEEK),
    weekday: index % DAYS_PER_WEEK,
  }));
}

export interface HeatmapMonthLabel {
  week: number;
  month: number;
  year: number;
}

/**
 * A label over each column that holds the first of a month (drawn days only), thinned by
 * `spaceMonthLabels` so that none crowds the one before it.
 */
export function heatmapMonthLabels(window: HeatmapWindow): HeatmapMonthLabel[] {
  const candidates: HeatmapMonthLabel[] = [];
  for (const cell of heatmapCells(window)) {
    const date = beijingCalendar(cell.start);
    if (date.day === 1) candidates.push({ week: cell.week, month: date.month, year: date.year });
  }
  return spaceMonthLabels(candidates);
}

/** Leaves out a label that would sit fewer than the minimum gap of columns after the last one kept, rather than overlap it. */
export function spaceMonthLabels(candidates: readonly HeatmapMonthLabel[]): HeatmapMonthLabel[] {
  const kept: HeatmapMonthLabel[] = [];
  for (const label of candidates) {
    const previous = kept.at(-1);
    if (previous === undefined || label.week - previous.week >= HEATMAP_MONTH_LABEL_MIN_GAP) kept.push(label);
  }
  return kept;
}

/** Quantiles at which the days with calls are split into the four levels. */
const LEVEL_QUANTILES = [0.25, 0.5, 0.75] as const;

/**
 * Upper bounds of levels 1–3, from the days that had calls only (empty days would otherwise drag
 * every bound to zero). Nearest-rank quantiles keep one extreme day from flattening the rest; a
 * bound repeated by the quantiles is kept once, so equal counts always share a level.
 */
export function heatmapThresholds(counts: readonly number[]): number[] {
  const active = counts.filter((count) => count > 0).sort((a, b) => a - b);
  if (active.length === 0) return [];
  const bounds = LEVEL_QUANTILES.map((quantile) => active[Math.max(0, Math.ceil(quantile * active.length) - 1)] as number);
  return [...new Set(bounds)];
}

/**
 * The colour level of a day: 0 without calls, otherwise 1 plus the number of bounds it exceeds.
 * When every active day has the same count they all sit at level 1; not every level need be used.
 */
export function heatmapLevel(count: number, thresholds: readonly number[]): number {
  if (count <= 0) return 0;
  return Math.min(HEATMAP_LEVELS, 1 + thresholds.filter((bound) => count > bound).length);
}

export interface HeatmapLayout {
  /** Side of one square. */
  cell: number;
  /** Cell plus gap: the distance from one column (or row) to the next. */
  pitch: number;
  /** Space between two squares, across and down. */
  gap: number;
  /** Width of all the columns together. */
  width: number;
}

/** Small enough that the year fits the card on any common window, so the map rarely has to scroll. */
export const HEATMAP_CELL_MIN_PX = 6;
/** Large enough that the year fills a wide card; past it the map stays this size and is centred. */
export const HEATMAP_CELL_MAX_PX = 28;
/** The gap between mid-sized squares; the gap follows the square's size so the grid keeps its rhythm. */
export const HEATMAP_GAP_PX = 3;
const HEATMAP_TIGHT_GAP_PX = 2;
const HEATMAP_WIDE_GAP_PX = 4;
const HEATMAP_GAP_FROM_PX = 10;
const HEATMAP_WIDE_GAP_FROM_PX = 20;

function gapFor(cell: number): number {
  if (cell >= HEATMAP_WIDE_GAP_FROM_PX) return HEATMAP_WIDE_GAP_PX;
  return cell >= HEATMAP_GAP_FROM_PX ? HEATMAP_GAP_PX : HEATMAP_TIGHT_GAP_PX;
}

function layoutOf(cell: number): HeatmapLayout {
  const gap = gapFor(cell);
  const pitch = cell + gap;
  return { cell, gap, pitch, width: HEATMAP_WEEKS * pitch - gap };
}

/**
 * The largest whole-pixel square, within the allowed sizes, that lets every column fit `available`,
 * so the year spans the card; below the smallest size the columns overflow and the map scrolls
 * inside its card.
 */
export function heatmapLayout(available: number): HeatmapLayout {
  for (let cell = HEATMAP_CELL_MAX_PX; cell > HEATMAP_CELL_MIN_PX; cell -= 1) {
    const layout = layoutOf(cell);
    if (layout.width <= available) return layout;
  }
  return layoutOf(HEATMAP_CELL_MIN_PX);
}

/** PageUp / PageDown move this many weeks, about a month, keeping the weekday. */
export const HEATMAP_PAGE_WEEKS = 4;

/** Where a key moves the focus within the grid; `undefined` keys are not the grid's. */
export function heatmapMove(index: number, key: string, count: number): number | undefined {
  const last = count - 1;
  const weekday = index % DAYS_PER_WEEK;
  /** The last drawn day of a row: in the current week, or in the week before when today comes earlier. */
  const rowEnd = (): number => {
    const candidate = Math.floor(last / DAYS_PER_WEEK) * DAYS_PER_WEEK + weekday;
    return candidate <= last ? candidate : candidate - DAYS_PER_WEEK;
  };
  const sameRow = (target: number): number => Math.max(weekday, Math.min(rowEnd(), target));
  switch (key) {
    case "ArrowRight":
      return sameRow(index + DAYS_PER_WEEK);
    case "ArrowLeft":
      return sameRow(index - DAYS_PER_WEEK);
    case "ArrowDown":
      return weekday === DAYS_PER_WEEK - 1 || index + 1 > last ? index : index + 1;
    case "ArrowUp":
      return weekday === 0 ? index : index - 1;
    case "Home":
      return weekday;
    case "End":
      return rowEnd();
    case "PageUp":
      return sameRow(index - HEATMAP_PAGE_WEEKS * DAYS_PER_WEEK);
    case "PageDown":
      return sameRow(index + HEATMAP_PAGE_WEEKS * DAYS_PER_WEEK);
    default:
      return undefined;
  }
}
