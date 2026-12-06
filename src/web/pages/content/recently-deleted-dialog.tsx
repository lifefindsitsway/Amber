import type { TFunction } from "i18next";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { FIGURE_DELETED_RETENTION_DAYS } from "../../../shared/defaults.ts";
import type { FigureDto, FigureVersionRef } from "../../../shared/dto/figure.ts";
import { ConfirmDialog } from "../../components/confirm-dialog.tsx";
import { Button } from "../../ui/button.tsx";
import { Checkbox } from "../../ui/checkbox.tsx";
import { Spinner } from "../../ui/feedback.tsx";
import { Modal } from "../../ui/modal.tsx";
import { FieldError } from "../../ui/notice.tsx";
import { useToast } from "../../ui/toast.tsx";
import { useFigureActions, useFigures, type FigureBatchResult } from "./figure-data.ts";
import { figureDownloadName } from "./figure-download.ts";
import { FigureThumbnail, SelectAllCheckbox, shiftOf, useFigureSelection } from "./figure-picker.tsx";

const NO_FIGURES: readonly FigureDto[] = [];
const DAY_MS = 24 * 60 * 60 * 1000;
/** Below this many days left, the countdown takes the warning colour. */
const EXPIRY_WARNING_DAYS = 3;
/** How often the countdowns are worked out again while the dialog is open. */
const COUNTDOWN_TICK_MS = 60 * 1000;

/**
 * How long a deleted figure can still be restored, by the server's rule: restorable while
 * `deletedAt + retention > now`. Whole days left (rounded down), `lessThanDay` in the last day,
 * `expired` once it has run out (the sweep removes it soon). `warn` below three days.
 */
export type RetentionLeft = { kind: "days"; days: number; warn: boolean } | { kind: "lessThanDay"; warn: true } | { kind: "expired"; warn: true };

export function retentionLeft(deletedAt: number, now: number): RetentionLeft {
  const left = deletedAt + FIGURE_DELETED_RETENTION_DAYS * DAY_MS - now;
  if (left <= 0) return { kind: "expired", warn: true };
  if (left < DAY_MS) return { kind: "lessThanDay", warn: true };
  return { kind: "days", days: Math.floor(left / DAY_MS), warn: left < EXPIRY_WARNING_DAYS * DAY_MS };
}

function retentionText(left: RetentionLeft, t: TFunction): string {
  if (left.kind === "expired") return t("figures.recent.expiring");
  if (left.kind === "lessThanDay") return t("figures.recent.lessThanDay");
  return t("figures.recent.daysLeft", { days: left.days });
}

/** `12月4日 23:03`: the deletion is at most the retention ago, so the year goes without saying. */
function deletedAtText(epochMs: number, language: string): string {
  return new Intl.DateTimeFormat(language, { month: "long", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(epochMs);
}

/**
 * What a purge did, in one sentence or two: how many went, then how many were left alone and
 * why (only the reasons that apply). `undefined` when nothing is to be said.
 */
export function purgeSummary(result: Extract<FigureBatchResult, { kind: "done" }>, t: TFunction): string | undefined {
  const reasons = [
    result.live.length > 0 ? t("figures.recent.reasonLive", { count: result.live.length }) : undefined,
    result.changed.length > 0 ? t("figures.recent.reasonChanged", { count: result.changed.length }) : undefined,
  ].filter((reason) => reason !== undefined);
  const left = result.live.length + result.changed.length;
  return summary(t, result.done.length > 0 ? t("figures.recent.purged", { count: result.done.length }) : undefined, left, reasons, "Purged");
}

/** What a batch restore did, as `purgeSummary` says it for a purge. */
export function restoreSummary(result: Extract<FigureBatchResult, { kind: "done" }>, t: TFunction): string | undefined {
  const reasons = [
    result.changed.length > 0 ? t("figures.recent.reasonChanged", { count: result.changed.length }) : undefined,
    result.failed.length > 0 ? t("figures.recent.reasonFailed", { count: result.failed.length }) : undefined,
  ].filter((reason) => reason !== undefined);
  const left = result.changed.length + result.failed.length;
  return summary(t, result.done.length > 0 ? t("figures.recent.restored", { count: result.done.length }) : undefined, left, reasons, "Restored");
}

function summary(t: TFunction, done: string | undefined, left: number, reasons: string[], kind: "Purged" | "Restored"): string | undefined {
  if (left === 0) return done;
  const why = reasons.join(t("figures.recent.reasonSeparator"));
  const options = { count: left, reasons: why };
  // Whole keys, so every key the page uses can be found in the source.
  if (done === undefined) return kind === "Purged" ? t("figures.recent.notPurged", options) : t("figures.recent.notRestored", options);
  const rest = kind === "Purged" ? t("figures.recent.notPurgedAlso", options) : t("figures.recent.notRestoredAlso", options);
  return `${done}${t("figures.recent.sentenceSeparator")}${rest}`;
}

/**
 * 「管理最近删除」: the recently deleted figures of a Content, none selected at first, each with
 * when it was deleted and how long it stays; 「恢复」 the selected ones, or 「彻底删除」 them
 * after a confirmation that names what is not affected. Results are said in toasts and the
 * dialog stays open for the rest; once none is left it says so.
 */
export function RecentlyDeletedDialog(props: { open: boolean; onOpenChange: (open: boolean) => void; contentId: string }) {
  if (!props.open) return null;
  return <OpenRecentlyDeletedDialog onOpenChange={props.onOpenChange} contentId={props.contentId} />;
}

function OpenRecentlyDeletedDialog(props: { onOpenChange: (open: boolean) => void; contentId: string }) {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const figures = useFigures(props.contentId);
  const deleted = figures.data?.recentlyDeleted ?? NO_FIGURES;
  const ids = useMemo(() => deleted.map((figure) => figure.id), [deleted]);
  const selection = useFigureSelection(ids, "none");
  const actions = useFigureActions(props.contentId);
  const [busy, setBusy] = useState<"restore" | "purge" | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  // The versions the user confirms: taken as the confirmation opens, sent as they were.
  const [confirming, setConfirming] = useState<readonly FigureVersionRef[] | undefined>(undefined);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), COUNTDOWN_TICK_MS);
    return () => clearInterval(timer);
  }, []);
  const [root, setRoot] = useState<Element | null>(null);
  const bodyRef = useCallback((node: HTMLDivElement | null) => setRoot(node?.closest("[data-modal-body]") ?? null), []);
  const count = selection.selected.length;
  const snapshot = (): FigureVersionRef[] => deleted.filter((figure) => selection.isSelected(figure.id)).map((figure) => ({ id: figure.id, version: figure.version }));

  const report = (result: FigureBatchResult, say: (done: Extract<FigureBatchResult, { kind: "done" }>) => string | undefined): void => {
    if (result.kind !== "done") return;
    const text = say(result);
    if (text !== undefined) toast.show({ tone: result.done.length > 0 ? "success" : "info", message: text });
    if (result.missing.length > 0) toast.show({ tone: "info", message: t("figures.recent.missing") });
  };

  const restore = async (): Promise<void> => {
    if (count === 0 || busy !== undefined) return;
    setBusy("restore");
    setError(undefined);
    const result = await actions.restoreMany(snapshot());
    setBusy(undefined);
    // Nothing came back and nothing else explains why: said here, the selection kept for another try.
    if (result.kind === "failed" || (result.done.length === 0 && result.changed.length === 0 && result.missing.length === 0)) {
      setError(t("figures.recent.restoreFailed"));
      return;
    }
    report(result, (done) => restoreSummary(done, t));
  };

  const purge = async (refs: readonly FigureVersionRef[]): Promise<void> => {
    setBusy("purge");
    setError(undefined);
    try {
      const result = await actions.purgeMany(refs);
      // The confirmation shows the failure and stays open.
      if (result.kind === "failed") throw result.error;
      report(result, (done) => purgeSummary(done, t));
    } finally {
      setBusy(undefined);
    }
  };

  const disabled = count === 0 || busy !== undefined;
  const empty = figures.data !== undefined && deleted.length === 0;

  return (
    <>
      <Modal
        open
        onOpenChange={(open) => {
          if (!open) props.onOpenChange(false);
        }}
        title={t("figures.recent.title")}
        description={t("figures.recent.intro", { days: FIGURE_DELETED_RETENTION_DAYS })}
        size="wide"
        testId="figure-recent-dialog"
        footer={
          empty ? (
            <Button onClick={() => props.onOpenChange(false)} data-testid="figure-recent-close">
              {t("figures.recent.close")}
            </Button>
          ) : (
            <div className="flex w-full flex-wrap items-center justify-between gap-3">
              <span className="text-sm text-muted" data-testid="figure-recent-selected">
                {t("figures.recent.selected", { count })}
              </span>
              <div className="flex items-center gap-2">
                <Button loading={busy === "restore"} disabled={disabled} onClick={() => void restore()} data-testid="figure-recent-restore">
                  {t("figures.recent.restore")}
                </Button>
                <Button className="text-danger" disabled={disabled} onClick={() => setConfirming(snapshot())} data-testid="figure-recent-purge">
                  {t("figures.recent.purge")}
                </Button>
              </div>
              {error === undefined ? null : (
                <FieldError id="figure-recent-error" className="w-full text-right" testId="figure-recent-error">
                  {error}
                </FieldError>
              )}
            </div>
          )
        }
      >
        <div ref={bodyRef} className="flex flex-col gap-2">
          {figures.data === undefined ? (
            <div className="flex justify-center py-8 text-muted">
              <Spinner />
            </div>
          ) : empty ? (
            <p className="py-8 text-center text-sm text-muted" data-testid="figure-recent-empty">
              {t("figures.recent.empty")}
            </p>
          ) : (
            <>
              <div className="sticky top-0 z-10 -mx-1 flex items-center justify-between gap-3 bg-surface px-1 py-1">
                <SelectAllCheckbox selection={selection} disabled={busy !== undefined} testId="figure-recent-all" />
                <span className="text-note text-muted">{t("figures.recent.count", { count: deleted.length })}</span>
              </div>
              <ul className="flex flex-col gap-1" data-testid="figure-recent-list">
                {deleted.map((figure) => {
                  const name = figureDownloadName(figure, t);
                  const on = selection.isSelected(figure.id);
                  const left = retentionLeft(figure.deletedAt ?? now, now);
                  return (
                    <li key={figure.id}>
                      <div
                        className={`flex cursor-pointer items-center gap-3 rounded-md border px-2 py-1.5 transition-colors duration-150 select-none motion-reduce:transition-none has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-accent ${
                          on ? "border-accent bg-sunken" : "border-transparent hover:bg-sunken"
                        } ${busy === undefined ? "" : "pointer-events-none opacity-60"}`}
                        onClick={(event) => {
                          if (busy === undefined) selection.toggle(figure.id, event.shiftKey);
                        }}
                        data-testid="figure-recent-row"
                        data-figure-id={figure.id}
                        data-selected={on ? "true" : "false"}
                      >
                        <Checkbox
                          checked={on}
                          disabled={busy !== undefined}
                          aria-label={t("figures.picker.select", { name })}
                          onClick={(event) => event.stopPropagation()}
                          onChange={(event) => selection.toggle(figure.id, shiftOf(event))}
                          data-testid="figure-recent-check"
                        />
                        <FigureThumbnail figure={figure} className="h-12 w-20 shrink-0 rounded border border-line" root={root} />
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="truncate text-sm" title={name}>
                            {name}
                          </span>
                          {figure.deletedAt === undefined ? null : <span className="text-xs text-muted">{t("figures.recent.deletedAt", { time: deletedAtText(figure.deletedAt, i18n.language) })}</span>}
                        </span>
                        <span className={`shrink-0 text-xs ${left.warn ? "text-warn" : "text-muted"}`} data-testid="figure-recent-left" data-warn={left.warn ? "true" : "false"}>
                          {retentionText(left, t)}
                        </span>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </div>
      </Modal>
      <ConfirmDialog
        open={confirming !== undefined}
        onOpenChange={(open) => {
          if (!open) setConfirming(undefined);
        }}
        title={t("figures.recent.confirmTitle", { count: confirming?.length ?? 0 })}
        description={t("figures.recent.confirmBody")}
        confirmLabel={t("figures.recent.confirm")}
        danger
        lockWhileBusy
        initialFocus="cancel"
        testId="figure-recent-confirm"
        onConfirm={() => purge(confirming ?? [])}
      />
    </>
  );
}
