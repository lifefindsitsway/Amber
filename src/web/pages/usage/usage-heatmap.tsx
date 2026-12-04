import type { TFunction } from "i18next";
import { CalendarDays } from "lucide-react";
import { Popover } from "radix-ui";
import { Fragment, memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import type { UsageSummaryResponse } from "../../../shared/dto/usage-analytics.ts";
import type { PriceCurrency } from "../../../shared/model-pricing.ts";
import { formatCompactCount, formatCount, formatMoney } from "../../format.ts";
import { Button } from "../../ui/button.tsx";
import { Skeleton } from "../../ui/feedback.tsx";
import { TextInput } from "../../ui/text-field.tsx";
import { Tooltip } from "../../ui/tooltip.tsx";
import { UsageError } from "./usage-error.tsx";
import {
  beijingCalendar,
  beijingDayStart,
  beijingIsoDate,
  beijingWeekday,
  DAYS_PER_WEEK,
  HEATMAP_LEVELS,
  HEATMAP_WEEKS,
  heatmapCells,
  heatmapLayout,
  heatmapLevel,
  heatmapMonthLabels,
  heatmapMove,
  heatmapThresholds,
  MS_PER_DAY,
  parseBeijingIsoDate,
  type HeatmapWindow,
} from "./usage-heatmap-scale.ts";
import { formatDurationRange } from "./usage-present.ts";
import { useElementSize } from "./use-element-size.ts";

const WEEKDAY_KEYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
/** Rows that carry a weekday label (Monday, Wednesday, Friday, Sunday); the others stay blank. */
const LABELLED_WEEKDAYS: ReadonlySet<number> = new Set([0, 2, 4, 6]);
/** Height of the month label line above the columns. */
const MONTH_ROW_PX = 16;
/** Room around the columns inside the scroller, so a focus outline on an edge square is not cut off. */
const SCROLL_PAD_PX = 4;
/** A scroller this close to its end still counts as resting at the newest week. */
const END_SLACK_PX = 2;
/** The weekday labels' column, beside the scroller: room for two characters and a gap. */
const WEEKDAY_COLUMN_PX = 32;
/** Room a month label takes at most ("12月"); one closer than this to the right edge is set flush right. */
const MONTH_LABEL_PX = 30;
/** Width assumed where nothing can be measured: room for the largest squares. */
const UNMEASURED_WIDTH = WEEKDAY_COLUMN_PX + heatmapLayout(Number.POSITIVE_INFINITY).width + 2 * SCROLL_PAD_PX;

/** The day index a delegated event landed on, if it was a square. */
function indexOf(target: EventTarget): number | undefined {
  const raw = target instanceof HTMLElement ? target.getAttribute("data-index") : null;
  return raw === null ? undefined : Number(raw);
}

/** The colour of a level; level 0 is a day without calls. */
export function heatColor(level: number): string {
  return `var(--usage-heat-${level})`;
}

/** What one day of the map holds: the request count and the values that go with it, as the server sent them. */
export interface HeatmapDayStats {
  requests: number;
  llmTokens: string;
  audioMs: string;
  cost: string;
}

/** Per-day totals keyed by the day's start, read from the daily buckets of a summary response. */
export function heatmapDays(response: UsageSummaryResponse): Map<number, HeatmapDayStats> {
  const days = new Map<number, HeatmapDayStats>();
  const totals = (metric: string): Map<number, string> => new Map((response.series.find((block) => block.metric === metric)?.buckets ?? []).map((bucket) => [bucket.start, bucket.total]));
  const llm = totals("llm_tokens");
  const audio = totals("audio");
  const cost = totals("cost");
  for (const [start, requests] of totals("requests")) {
    days.set(start, { requests: Number(requests), llmTokens: llm.get(start) ?? "0", audioMs: audio.get(start) ?? "0", cost: cost.get(start) ?? "0" });
  }
  return days;
}

const isZero = (raw: string): boolean => /^0*(\.0*)?$/.test(raw);

/** The date of a day as a sentence names it: 「2026 年 11 月 6 日 周五」. */
export function heatmapDateLabel(start: number, t: TFunction): string {
  const { year, month, day } = beijingCalendar(start);
  const weekday = WEEKDAY_KEYS[beijingWeekday(start)] ?? "mon";
  return t("usage.heatmap.date", { year, month, day, weekday: t(`usage.heatmap.weekday.${weekday}`) });
}

/**
 * The line a day's tooltip and its accessible name read: the date, then only what is known and
 * not zero. A missing value is left out rather than written as 0.
 */
export function heatmapDayText(start: number, stats: HeatmapDayStats | undefined, currency: PriceCurrency, t: TFunction): string {
  const parts = [heatmapDateLabel(start, t)];
  if (stats === undefined || stats.requests <= 0) {
    if (stats !== undefined) parts.push(t("usage.heatmap.noCalls"));
    return parts.join(t("usage.heatmap.separator"));
  }
  parts.push(t("usage.heatmap.calls", { n: formatCount(stats.requests) }));
  if (!isZero(stats.llmTokens)) parts.push(t("usage.heatmap.llm", { value: formatCompactCount(stats.llmTokens) }));
  if (!isZero(stats.audioMs)) parts.push(t("usage.heatmap.audio", { value: formatDurationRange(Number(stats.audioMs), t) }));
  if (!isZero(stats.cost)) parts.push(t("usage.heatmap.cost", { value: formatMoney({ currency, amount: stats.cost }) }));
  return parts.join(t("usage.heatmap.separator"));
}

/**
 * A day's tooltip: the date with its square's colour, then one row per known, non-zero value,
 * labels on the left and values right-aligned, so the numbers are read down a column rather than
 * picked out of a sentence. The accessible name stays the one-line `heatmapDayText`.
 */
function HeatmapDayCard(props: { start: number; stats: HeatmapDayStats | undefined; level: number; currency: PriceCurrency }) {
  const { t } = useTranslation();
  const { stats } = props;
  const rows: Array<[string, string]> = [];
  if (stats !== undefined && stats.requests > 0) {
    rows.push([t("usage.heatmap.card.calls"), t("usage.heatmap.card.callsValue", { n: formatCount(stats.requests) })]);
    if (!isZero(stats.llmTokens)) rows.push([t("usage.heatmap.card.llm"), t("usage.heatmap.card.tokens", { value: formatCompactCount(stats.llmTokens) })]);
    if (!isZero(stats.audioMs)) rows.push([t("usage.heatmap.card.audio"), formatDurationRange(Number(stats.audioMs), t)]);
    if (!isZero(stats.cost)) rows.push([t("usage.heatmap.card.cost"), formatMoney({ currency: props.currency, amount: stats.cost })]);
  }
  return (
    <span className="flex w-52 flex-col gap-1.5" data-testid="usage-heatmap-card">
      <span className="flex items-center gap-1.5 font-medium">
        <span aria-hidden="true" className="size-2.5 shrink-0 rounded-[2px]" style={{ background: heatColor(props.level) }} />
        {heatmapDateLabel(props.start, t)}
      </span>
      {rows.length > 0 ? (
        <span className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 border-t border-line pt-1.5">
          {rows.map(([label, value]) => (
            <Fragment key={label}>
              <span className="text-muted">{label}</span>
              <span className="text-right tabular-nums">{value}</span>
            </Fragment>
          ))}
        </span>
      ) : stats !== undefined ? (
        <span className="text-muted">{t("usage.heatmap.noCalls")}</span>
      ) : null}
    </span>
  );
}

/**
 * Beijing midnight of today, kept current: recomputed when the page becomes visible again and at
 * each Beijing midnight while it stays open, so the map's last column is always today.
 */
export function useBeijingToday(): number {
  const [today, setToday] = useState(() => beijingDayStart(Date.now()));
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = (): void => {
      const now = Date.now();
      const current = beijingDayStart(now);
      setToday(current);
      clearTimeout(timer);
      // A timer that fires a little early finds the same day and simply waits again.
      timer = setTimeout(schedule, current + MS_PER_DAY - now);
    };
    schedule();
    const onVisible = (): void => {
      if (document.visibilityState === "visible") schedule();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);
  return today;
}

export interface UsageHeatmapProps {
  window: HeatmapWindow;
  response: UsageSummaryResponse | undefined;
  /** Nothing to show yet: the first answer has not arrived (or the currency is still being settled). */
  pending: boolean;
  /** The read failed and nothing is cached. */
  failed: boolean;
  /** The answer shown is the previous one while new filters load: dimmed, and days cannot be opened. */
  stale: boolean;
  currency: PriceCurrency;
  /** Start of the day the page is drilled into, outlined on the map. */
  selectedDay: number | undefined;
  onRetry: () => void;
  onOpenDay: (start: number) => void;
}

/**
 * The year of calls at a glance, between the summary and the analysis: one square per Beijing
 * day, Monday-first week columns, coloured by the number of calls. A square or the date field in
 * its footer opens that day's hourly trend.
 */
export const UsageHeatmap = memo(function UsageHeatmap(props: UsageHeatmapProps) {
  const { t } = useTranslation();
  const titleId = useId();
  // Measured on the row, which every state keeps mounted; the weekday column has a fixed width.
  const [rowRef, measured] = useElementSize<HTMLDivElement>({ width: UNMEASURED_WIDTH, height: 0 });
  const scrollerRef = useRef<HTMLDivElement>(null);
  const available = measured.width - WEEKDAY_COLUMN_PX;
  const layout = heatmapLayout(available - 2 * SCROLL_PAD_PX);
  const body = props.failed ? "error" : props.pending || props.response === undefined ? "loading" : "grid";
  const gridHeight = MONTH_ROW_PX + DAYS_PER_WEEK * layout.pitch - layout.gap;
  const empty = props.response !== undefined && props.response.summary.requests === 0;

  return (
    <section aria-labelledby={titleId} className="rounded-lg border border-line bg-panel" data-testid="usage-heatmap">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 px-4 pt-3 pb-2">
        <div className="min-w-0">
          <h2 id={titleId} className="text-sm font-medium">
            {t("usage.heatmap.title")}
          </h2>
          <p className="text-xs text-muted">{t("usage.heatmap.subtitle")}</p>
        </div>
        <Legend />
      </div>
      <div ref={rowRef} className="mx-4">
        {/* As wide as the year at its size, centred once the squares stop growing on a very wide card. */}
        <div className="mx-auto flex" style={{ maxWidth: WEEKDAY_COLUMN_PX + layout.width + 2 * SCROLL_PAD_PX }}>
          {body === "error" ? (
            <div className="flex flex-1 items-center justify-center" style={{ minHeight: gridHeight + 2 * SCROLL_PAD_PX }} data-testid="usage-heatmap-error">
              <UsageError message={t("usage.heatmap.error")} onRetry={props.onRetry} />
            </div>
          ) : (
            <>
              <WeekdayLabels cell={layout.cell} gap={layout.gap} />
              {/* Scrolls only when the year cannot fit even at the smallest squares; otherwise no scroll bar at all. */}
              <div ref={scrollerRef} className={`min-w-0 flex-1 ${layout.width + 2 * SCROLL_PAD_PX > available ? "overflow-x-auto" : "overflow-hidden"}`} data-testid="usage-heatmap-scroller">
                {body === "loading" ? (
                  <div role="status" aria-busy="true" style={{ width: layout.width + 2 * SCROLL_PAD_PX, padding: SCROLL_PAD_PX }} data-testid="usage-heatmap-skeleton">
                    <span className="sr-only">{t("common.state.loading")}</span>
                    <Skeleton width={layout.width} height={gridHeight} />
                  </div>
                ) : (
                  <HeatmapGrid {...props} response={props.response as UsageSummaryResponse} layout={layout} scroller={scrollerRef} available={available} />
                )}
              </div>
            </>
          )}
        </div>
      </div>
      {empty && body === "grid" ? (
        <p className="px-4 pt-1 text-note text-muted" data-testid="usage-heatmap-empty">
          {t("usage.heatmap.empty")}
        </p>
      ) : null}
      <div className="flex items-center justify-between gap-3 px-4 pt-1 pb-2">
        <span className="text-xs text-muted">{t("usage.heatmap.timezone")}</span>
        <DatePicker today={props.window.today} selectedDay={props.selectedDay} onOpenDay={props.onOpenDay} />
      </div>
    </section>
  );
});

function Legend() {
  const { t } = useTranslation();
  return (
    <div className="flex items-center gap-1.5 text-xs text-muted" role="img" aria-label={t("usage.heatmap.legendLabel")} data-testid="usage-heatmap-legend">
      <span aria-hidden="true">{t("usage.heatmap.legendLess")}</span>
      {Array.from({ length: HEATMAP_LEVELS + 1 }, (_, level) => (
        <span key={level} aria-hidden="true" className="size-2.5 rounded-[2px]" style={{ background: heatColor(level) }} />
      ))}
      <span aria-hidden="true">{t("usage.heatmap.legendMore")}</span>
    </div>
  );
}

/** Weekday names beside the rows, outside the scroller so they stay put while the weeks scroll. */
function WeekdayLabels(props: { cell: number; gap: number }) {
  const { t } = useTranslation();
  return (
    <div
      aria-hidden="true"
      className="flex shrink-0 flex-col text-[11px] leading-none text-muted"
      style={{ width: WEEKDAY_COLUMN_PX, paddingTop: SCROLL_PAD_PX + MONTH_ROW_PX, gap: props.gap }}
      data-testid="usage-heatmap-weekdays"
    >
      {WEEKDAY_KEYS.map((key, row) => (
        <span key={key} className="flex items-center" style={{ height: props.cell }}>
          {LABELLED_WEEKDAYS.has(row) ? t(`usage.heatmap.weekday.${key}`) : null}
        </span>
      ))}
    </div>
  );
}

function HeatmapGrid(
  props: UsageHeatmapProps & {
    response: UsageSummaryResponse;
    layout: ReturnType<typeof heatmapLayout>;
    scroller: RefObject<HTMLDivElement | null>;
    available: number;
  },
) {
  const { t } = useTranslation();
  const { layout, window, currency, stale } = props;
  const cells = useMemo(() => heatmapCells(window), [window]);
  const months = useMemo(() => heatmapMonthLabels(window), [window]);
  const days = useMemo(() => heatmapDays(props.response), [props.response]);
  const thresholds = useMemo(() => heatmapThresholds(cells.map((cell) => days.get(cell.start)?.requests ?? 0)), [cells, days]);
  const selectedIndex = props.selectedDay === undefined ? undefined : cells.find((cell) => cell.start === props.selectedDay)?.index;
  // The tab stop is remembered as a day, not a position, so a new week shifting the columns keeps it on that day.
  const [focusDay, setFocusDay] = useState<number>(() => props.selectedDay ?? window.today);
  const [hovered, setHovered] = useState<number | undefined>(undefined);
  const [focused, setFocused] = useState<number | undefined>(undefined);
  const gridRef = useRef<HTMLDivElement>(null);
  const tabIndexCell = Math.max(0, Math.min(cells.length - 1, Math.round((focusDay - window.from) / MS_PER_DAY)));
  // A day opened from elsewhere (the date field, the address) becomes where the keyboard enters.
  useEffect(() => {
    if (props.selectedDay !== undefined) setFocusDay(props.selectedDay);
  }, [props.selectedDay]);
  const setFocusIndex = (index: number): void => {
    const cell = cells[index];
    if (cell !== undefined) setFocusDay(cell.start);
  };

  // The scroller rests at the newest week until the user scrolls away; after that a re-render,
  // a resize (the sidebar folding) or a new day keeps the weeks they were looking at in view.
  const pinned = useRef(true);
  const leftColumn = useRef(0);
  const previousFrom = useRef(window.from);
  const scroller = props.scroller;
  useLayoutEffect(() => {
    const element = scroller.current;
    if (element === null) return;
    const shift = Math.round((window.from - previousFrom.current) / (DAYS_PER_WEEK * MS_PER_DAY));
    previousFrom.current = window.from;
    if (pinned.current) {
      element.scrollLeft = element.scrollWidth;
      return;
    }
    leftColumn.current = Math.max(0, leftColumn.current - shift);
    element.scrollLeft = leftColumn.current * layout.pitch;
  }, [scroller, layout.pitch, props.available, window.from]);
  useEffect(() => {
    const element = scroller.current;
    if (element === null) return undefined;
    const onScroll = (): void => {
      // A wider scroller (the sidebar folding) clamps the position to its new end; that is not the
      // user moving, so the place they chose is kept for when the scroller narrows again.
      const max = element.scrollWidth - element.clientWidth;
      const clamped = !pinned.current && element.scrollLeft >= max - END_SLACK_PX && leftColumn.current * layout.pitch > max + END_SLACK_PX;
      if (clamped) return;
      pinned.current = element.scrollLeft + element.clientWidth >= element.scrollWidth - END_SLACK_PX;
      leftColumn.current = element.scrollLeft / layout.pitch;
    };
    element.addEventListener("scroll", onScroll, { passive: true });
    return () => element.removeEventListener("scroll", onScroll);
  }, [scroller, layout.pitch]);

  /** Scrolls the scroller just enough to show a column (keyboard focus never lands off-screen). */
  const reveal = (week: number): void => {
    const element = scroller.current;
    if (element === null) return;
    const left = SCROLL_PAD_PX + week * layout.pitch;
    const right = left + layout.cell;
    if (left - SCROLL_PAD_PX < element.scrollLeft) element.scrollLeft = left - SCROLL_PAD_PX;
    else if (right + SCROLL_PAD_PX > element.scrollLeft + element.clientWidth) element.scrollLeft = right + SCROLL_PAD_PX - element.clientWidth;
  };

  const open = (index: number): void => {
    const cell = cells[index];
    if (cell !== undefined && !stale) props.onOpenDay(cell.start);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      open(tabIndexCell);
      return;
    }
    if (event.key === "Escape") {
      setFocused(undefined);
      setHovered(undefined);
      return;
    }
    const next = heatmapMove(tabIndexCell, event.key, cells.length);
    if (next === undefined) return;
    event.preventDefault();
    setFocusIndex(next);
    setHovered(undefined);
    const cell = cells[next];
    if (cell === undefined) return;
    reveal(cell.week);
    gridRef.current?.querySelector<HTMLElement>(`[data-index="${next}"]`)?.focus({ preventScroll: true });
  };

  const shown = hovered ?? focused;
  const shownCell = shown === undefined ? undefined : cells[shown];
  // The squares depend only on the data, the size, the tab stop and the selection: hovering or
  // focusing (which only move the tooltip) leaves these 365–371 elements alone.
  const squares = useMemo(
    () =>
      Array.from({ length: DAYS_PER_WEEK }, (_, weekday) => (
        <div key={WEEKDAY_KEYS[weekday]} role="row" className="flex" style={{ gap: layout.gap }}>
          {cells
            .filter((cell) => cell.weekday === weekday)
            .map((cell) => {
              const stats = days.get(cell.start);
              const level = heatmapLevel(stats?.requests ?? 0, thresholds);
              const selected = cell.index === selectedIndex;
              return (
                <div
                  key={cell.index}
                  role="gridcell"
                  tabIndex={cell.index === tabIndexCell ? 0 : -1}
                  aria-label={heatmapDayText(cell.start, stats, currency, t)}
                  aria-selected={selected}
                  aria-disabled={stale ? "true" : undefined}
                  className={[
                    "shrink-0 rounded-[2px]",
                    stale ? "cursor-default" : "cursor-pointer hover:outline-1 hover:outline-muted",
                    "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent",
                    selected ? "ring-2 ring-ink" : "",
                  ].join(" ")}
                  style={{ width: layout.cell, height: layout.cell, background: heatColor(level) }}
                  data-index={cell.index}
                  data-date={beijingIsoDate(cell.start)}
                  data-level={level}
                  data-testid="usage-heatmap-cell"
                />
              );
            })}
        </div>
      )),
    [cells, days, thresholds, selectedIndex, tabIndexCell, currency, t, stale, layout.cell],
  );

  return (
    <div
      className={`relative transition-opacity duration-150 motion-reduce:transition-none ${stale ? "opacity-60" : ""}`}
      style={{ width: layout.width + 2 * SCROLL_PAD_PX, padding: SCROLL_PAD_PX }}
      data-stale={stale ? "true" : undefined}
    >
      <div aria-hidden="true" className="relative text-[11px] leading-none text-muted" style={{ height: MONTH_ROW_PX }} data-testid="usage-heatmap-months">
        {months.map((label) => (
          <span
            key={`${label.year}-${label.month}`}
            className="absolute top-0 whitespace-nowrap"
            // A label in the last columns would stick out past the grid and make the card scroll.
            style={label.week * layout.pitch + MONTH_LABEL_PX > layout.width ? { right: 0 } : { left: label.week * layout.pitch }}
            data-testid="usage-heatmap-month"
            data-week={label.week}
          >
            {t("usage.heatmap.month", { month: label.month })}
          </span>
        ))}
      </div>
      <div
        ref={gridRef}
        role="grid"
        aria-label={t("usage.heatmap.gridLabel")}
        aria-readonly="true"
        aria-busy={stale ? "true" : undefined}
        className="flex flex-col"
        style={{ gap: layout.gap }}
        onKeyDown={onKeyDown}
        onFocus={(event) => {
          const index = Number(event.target.getAttribute("data-index"));
          if (Number.isInteger(index)) {
            setFocusIndex(index);
            setFocused(index);
          }
        }}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(undefined);
        }}
        // Delegated, so the squares themselves carry no handlers and need not re-render as the pointer moves.
        onPointerOver={(event) => setHovered(indexOf(event.target))}
        onPointerLeave={() => setHovered(undefined)}
        onClick={(event) => {
          const index = indexOf(event.target);
          if (index === undefined) return;
          setFocusIndex(index);
          open(index);
        }}
        data-testid="usage-heatmap-grid"
      >
        {squares}
      </div>
      {shownCell === undefined ? null : (
        <Tooltip
          key={shownCell.index}
          // Fully controlled: Radix would close it on any scroll of the scroller, including the one that
          // brings a keyboard-focused square into view. Escape is handled by the grid itself.
          open
          content={
            <HeatmapDayCard
              start={shownCell.start}
              stats={days.get(shownCell.start)}
              level={heatmapLevel(days.get(shownCell.start)?.requests ?? 0, thresholds)}
              currency={currency}
            />
          }
          testId="usage-heatmap-tooltip"
        >
          <span
            aria-hidden="true"
            className="pointer-events-none absolute"
            style={{
              left: SCROLL_PAD_PX + shownCell.week * layout.pitch,
              top: SCROLL_PAD_PX + MONTH_ROW_PX + shownCell.weekday * layout.pitch,
              width: layout.cell,
              height: layout.cell,
            }}
          />
        </Tooltip>
      )}
    </div>
  );
}

/**
 * The equivalent of a square for any date: a small date field in a popover. The squares are
 * smaller than a comfortable pointer target, so every day can also be reached this way.
 */
function DatePicker(props: { today: number; selectedDay: number | undefined; onOpenDay: (start: number) => void }) {
  const { t } = useTranslation();
  const inputId = useId();
  const [open, setOpen] = useState(false);
  const max = beijingIsoDate(props.today);
  const [value, setValue] = useState(max);
  const chosen = parseBeijingIsoDate(value);
  const valid = chosen !== undefined && chosen <= props.today;

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (!valid || chosen === undefined) return;
    setOpen(false);
    props.onOpenDay(chosen);
  };

  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        if (next) setValue(beijingIsoDate(props.selectedDay !== undefined && props.selectedDay <= props.today ? props.selectedDay : props.today));
        setOpen(next);
      }}
    >
      <Popover.Trigger asChild>
        <Button variant="ghost" size="sm" className="text-muted hover:text-ink" data-testid="usage-heatmap-by-date">
          <CalendarDays size={14} aria-hidden="true" />
          {t("usage.heatmap.byDate")}
        </Button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          side="top"
          align="end"
          sideOffset={6}
          collisionPadding={8}
          className="z-50 rounded-md border border-line bg-surface p-3 text-sm shadow-lg"
          data-testid="usage-heatmap-date-popover"
        >
          <form onSubmit={submit} className="flex flex-col gap-2">
            <label htmlFor={inputId} className="text-xs text-muted">
              {t("usage.heatmap.dateLabel")}
            </label>
            <div className="flex items-center gap-2">
              <TextInput
                id={inputId}
                type="date"
                size="sm"
                required
                max={max}
                value={value}
                onChange={(event) => setValue(event.target.value)}
                invalid={value !== "" && !valid}
                className="w-40"
                data-testid="usage-heatmap-date-input"
              />
              <Button type="submit" size="sm" disabled={!valid} data-testid="usage-heatmap-date-submit">
                {t("usage.heatmap.view")}
              </Button>
            </div>
          </form>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
