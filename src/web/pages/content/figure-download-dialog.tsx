import { LoaderCircle } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { FigureDownloadFormat, FigureDto } from "../../../shared/dto/figure.ts";
import { Button } from "../../ui/button.tsx";
import { Spinner } from "../../ui/feedback.tsx";
import { Modal } from "../../ui/modal.tsx";
import { FieldError } from "../../ui/notice.tsx";
import { SegmentedControl } from "../usage/usage-controls.tsx";
import { useFigures } from "./figure-data.ts";
import { figureDownloadName, figuresInReadingOrder, useDownloadFormat, useFigureDownloader } from "./figure-download.ts";
import { FigurePickerGrid, SelectAllCheckbox, useFigureSelection } from "./figure-picker.tsx";

const NO_FIGURES: readonly FigureDto[] = [];

/** Where a download stands: choosing, waiting for the server (cancellable), or saving the file (the save dialog may be open). */
type Phase = "idle" | "preparing" | "saving";

/**
 * 「下载图片」: every live figure of the Content in reading order (`placedIds` is the reading
 * view's order of the whole text, so a filter on screen hides none here), all selected at
 * first; PNG or JPG, remembered for single downloads too; one figure saves as an image, several
 * as a ZIP. Nothing is kept while closed: opening again starts from all selected.
 */
export function FigureDownloadDialog(props: { open: boolean; onOpenChange: (open: boolean) => void; contentId: string; placedIds: () => readonly string[] | undefined }) {
  if (!props.open) return null;
  return <OpenDownloadDialog onOpenChange={props.onOpenChange} contentId={props.contentId} placedIds={props.placedIds} />;
}

function OpenDownloadDialog(props: { onOpenChange: (open: boolean) => void; contentId: string; placedIds: () => readonly string[] | undefined }) {
  const { t } = useTranslation();
  const figures = useFigures(props.contentId);
  const items = figures.data?.items ?? NO_FIGURES;
  const { placedIds } = props;
  const ordered = useMemo(() => figuresInReadingOrder(items, placedIds()), [items, placedIds]);
  const ids = useMemo(() => ordered.map((figure) => figure.id), [ordered]);
  const selection = useFigureSelection(ids, "all");
  const [format, setFormat] = useDownloadFormat();
  const downloader = useFigureDownloader(props.contentId);
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState<string | undefined>(undefined);
  const abort = useRef<AbortController | undefined>(undefined);
  const cancelButton = useRef<HTMLButtonElement>(null);
  // Leaving the page while preparing (back, a shortcut) unmounts the dialog: the request stops
  // with it, so the server frees its download slot and no save pops up somewhere else later.
  useEffect(() => () => abort.current?.abort(), []);
  // The dialog's scrolling body: thumbnails load as they come near its visible part.
  const [root, setRoot] = useState<Element | null>(null);
  const bodyRef = useCallback((node: HTMLDivElement | null) => setRoot(node?.closest("[data-modal-body]") ?? null), []);
  const count = selection.selected.length;
  const busy = phase !== "idle";
  // The download button turns disabled as preparing starts; focus moves to 「取消」 so the
  // keyboard stays inside the dialog and can stop the request (Esc would close the dialog).
  useEffect(() => {
    if (phase === "preparing") cancelButton.current?.focus({ preventScroll: true });
  }, [phase]);

  const submit = async (): Promise<void> => {
    if (count === 0 || busy) return;
    const controller = new AbortController();
    abort.current = controller;
    setPhase("preparing");
    setError(undefined);
    const outcome = await downloader.download(selection.selected, format, { signal: controller.signal, onSaving: () => setPhase("saving") });
    if (abort.current === controller) abort.current = undefined;
    if (outcome.kind === "saved") {
      props.onOpenChange(false);
      return;
    }
    setPhase("idle");
    // A cancelled request, a closed save dialog and figures deleted meanwhile (the toast says
    // so and the list drops them) keep the dialog as it was; anything else says why here.
    if (outcome.kind === "failed") setError(outcome.message);
  };
  // Stops the request without a word; the selection stays for another try.
  const cancel = (): void => {
    abort.current?.abort();
    abort.current = undefined;
    setPhase("idle");
  };
  const changeOpen = (open: boolean): void => {
    if (open) return;
    // The file is being saved: the save goes on, and the dialog closes when it is done.
    if (phase === "saving") return;
    abort.current?.abort();
    props.onOpenChange(false);
  };

  const formats = [
    { value: "png" as const, label: t("figures.download.png"), disabled: busy },
    { value: "jpeg" as const, label: t("figures.download.jpeg"), disabled: busy },
  ];
  const hint = format === "png" ? t("figures.download.pngHint") : t("figures.download.jpegHint");

  return (
    <Modal
      open
      onOpenChange={changeOpen}
      title={t("figures.download.action")}
      description={t("figures.download.summary", { total: ordered.length, selected: count })}
      size="wide"
      testId="figure-download-dialog"
      footer={
        <div className="flex w-full flex-wrap items-start justify-between gap-x-6 gap-y-3">
          <div className="flex min-w-0 flex-col gap-1">
            <div className="flex items-center gap-2">
              <span className="text-sm" aria-hidden="true">
                {t("figures.download.format")}
              </span>
              <SegmentedControl<FigureDownloadFormat> value={format} options={formats} onChange={setFormat} ariaLabel={t("figures.download.format")} testId="figure-download-format" />
            </div>
            <p className="text-note text-muted" data-testid="figure-download-format-hint">
              {hint}
            </p>
          </div>
          <div className="flex flex-col items-end gap-1">
            <div className="flex items-center gap-2">
              {phase === "saving" ? null : (
                <Button ref={cancelButton} onClick={phase === "preparing" ? cancel : () => changeOpen(false)} data-testid="figure-download-cancel">
                  {t("common.action.cancel")}
                </Button>
              )}
              <Button variant="primary" disabled={count === 0 || busy} aria-busy={busy} onClick={() => void submit()} data-testid="figure-download-submit">
                {busy ? (
                  <>
                    {/* In the label's colour, so it reads on the button as the text does. */}
                    <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
                    {t("figures.download.preparing")}
                  </>
                ) : (
                  t("figures.download.submit", { count })
                )}
              </Button>
            </div>
            {count > 1 ? (
              <span className="text-xs text-muted" data-testid="figure-download-zip">
                {t("figures.download.zip")}
              </span>
            ) : null}
            {error === undefined ? null : (
              <FieldError id="figure-download-error" className="max-w-80 text-right" testId="figure-download-error">
                {error}
              </FieldError>
            )}
          </div>
        </div>
      }
    >
      <div ref={bodyRef} className="flex flex-col gap-3">
        {figures.data === undefined ? (
          <div className="flex justify-center py-8 text-muted">
            <Spinner />
          </div>
        ) : ordered.length === 0 ? (
          <p className="py-8 text-center text-sm text-muted" data-testid="figure-download-empty">
            {t("figures.download.empty")}
          </p>
        ) : (
          <>
            <div className="sticky top-0 z-10 -mx-1 flex items-center justify-between gap-3 bg-surface px-1 py-1">
              <SelectAllCheckbox selection={selection} disabled={busy} />
              <span className="text-note text-muted">{t("figures.download.order")}</span>
            </div>
            <FigurePickerGrid figures={ordered} selection={selection} name={(figure) => figureDownloadName(figure, t)} root={root} disabled={busy} />
          </>
        )}
      </div>
    </Modal>
  );
}
