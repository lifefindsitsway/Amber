import { useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { FIGURE_DOWNLOAD_MAX_BYTES } from "../../../shared/defaults.ts";
import { formatBytes } from "../../../shared/units.ts";
import { FIGURE_DOWNLOAD_FORMATS, type FigureDownloadFormat, type FigureDownloadRequest, type FigureDto } from "../../../shared/dto/figure.ts";
import { ApiError } from "../../api/client.ts";
import { useApi } from "../../api/context.tsx";
import { isDesktop } from "../../desktop/bridge.ts";
import { exportSaver } from "../../export/export-saver.ts";
import { formatDuration } from "../../format.ts";
import { useToast } from "../../ui/toast.tsx";
import { contentKeys } from "./content-data.ts";

/** Where the format the user last downloaded figures in is kept; the batch dialog and single downloads share it. */
export const FIGURE_DOWNLOAD_FORMAT_KEY = "amber.figures.downloadFormat";
/** PNG until the user picks another: it loses nothing of the stored image. */
const DEFAULT_FORMAT: FigureDownloadFormat = "png";

function isFormat(value: string | null): value is FigureDownloadFormat {
  return value !== null && (FIGURE_DOWNLOAD_FORMATS as readonly string[]).includes(value);
}

/** The format figures are downloaded in: the one last chosen, else PNG. Storage that cannot be read only loses the choice. */
export function rememberedDownloadFormat(): FigureDownloadFormat {
  try {
    const stored = localStorage.getItem(FIGURE_DOWNLOAD_FORMAT_KEY);
    return isFormat(stored) ? stored : DEFAULT_FORMAT;
  } catch {
    return DEFAULT_FORMAT;
  }
}

export function rememberDownloadFormat(format: FigureDownloadFormat): void {
  try {
    localStorage.setItem(FIGURE_DOWNLOAD_FORMAT_KEY, format);
  } catch {
    // Not remembered: the next download starts from PNG again.
  }
}

/** The remembered format as state: changing it remembers it at once. */
export function useDownloadFormat(): [FigureDownloadFormat, (format: FigureDownloadFormat) => void] {
  const [format, setFormat] = useState(rememberedDownloadFormat);
  const change = useCallback((next: FigureDownloadFormat) => {
    rememberDownloadFormat(next);
    setFormat(next);
  }, []);
  return [format, change];
}

/**
 * A figure's name as the download and recently deleted lists show it, by the rule the server
 * names files with: a frame by its capture time, else the first line of its caption, else
 * 「图片」. On screen the time keeps its colon; only file names, which cannot hold one, use 「-」.
 */
export function figureDownloadName(figure: Pick<FigureDto, "capturedAtMs" | "caption">, t: TFunction): string {
  if (figure.capturedAtMs !== undefined) return t("figures.name.capture", { time: formatDuration(figure.capturedAtMs) });
  const firstLine = figure.caption
    ?.split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line !== "");
  return firstLine ?? t("figures.name.image");
}

/** The order of figures with no place in the reading: by time in the text, then as placed there, then by age. */
export function compareUnplaced(a: FigureDto, b: FigureDto): number {
  return a.placement.displayMs - b.placement.displayMs || a.placement.sortKey - b.placement.sortKey || a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * The live figures in reading order: first as the reading view places them in the whole text
 * (`placedIds`, whatever a filter hides), then the rest (waiting for a place, or not placed in the
 * revision on screen) by `compareUnplaced`. Without a reading view every figure goes by that order.
 */
export function figuresInReadingOrder(items: readonly FigureDto[], placedIds: readonly string[] | undefined): FigureDto[] {
  const byId = new Map(items.map((figure) => [figure.id, figure]));
  const placed: FigureDto[] = [];
  const seen = new Set<string>();
  for (const id of placedIds ?? []) {
    const figure = byId.get(id);
    if (figure === undefined || seen.has(id)) continue;
    seen.add(id);
    placed.push(figure);
  }
  const rest = items.filter((figure) => !seen.has(figure.id)).sort(compareUnplaced);
  return [...placed, ...rest];
}

/**
 * How a download ended. `saved` and `missing` have already been said in a toast; `dismissed`
 * is the save dialog closed without saving and `aborted` a request the user cancelled, neither
 * of which says anything; `failed` carries the words for where the download was started.
 */
export type FigureDownloadOutcome = { kind: "saved"; filename: string } | { kind: "dismissed" } | { kind: "aborted" } | { kind: "missing" } | { kind: "failed"; message: string };

const TOO_LARGE = "invalid_request.figure_download_too_large";

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

/**
 * The words for a failed download: the server's own (it names the size limit when the result is
 * too large), else ours. A reply that grew past the limit while being read counts as too large.
 */
export function figureDownloadErrorText(error: unknown, t: TFunction): string {
  if (!(error instanceof ApiError)) return t("figures.download.failed");
  if (error.error.userMessage !== "") return error.error.userMessage;
  if (error.error.code === TOO_LARGE || error.error.upstreamMessage === "response too large") return t("figures.download.tooLarge", { size: formatBytes(FIGURE_DOWNLOAD_MAX_BYTES) });
  return t("figures.download.failed");
}

export interface FigureDownloader {
  /**
   * Converts `figureIds` (in this order) on the server and saves the result: one image as
   * itself, several as a ZIP. `onSaving` is called once the file is here and the save begins
   * (in the desktop client a save dialog opens; cancelling the request is no longer possible).
   */
  download(figureIds: readonly string[], format: FigureDownloadFormat, options?: { signal?: AbortSignal; onSaving?: () => void }): Promise<FigureDownloadOutcome>;
}

/**
 * Downloads figures of a Content as PNG or JPEG through the export saver (the desktop client's
 * save dialog, the browser's download). The reply is read only up to `FIGURE_DOWNLOAD_MAX_BYTES`
 * and only when it is the kind of file asked for. A figure deleted meanwhile (`not_found`) has
 * the list read again and says so; the toast after saving names the file.
 */
export function useFigureDownloader(contentId: string): FigureDownloader {
  const { t } = useTranslation();
  const client = useApi();
  const queryClient = useQueryClient();
  const toast = useToast();
  return useMemo<FigureDownloader>(
    () => ({
      download: async (figureIds, format, options = {}) => {
        const body: FigureDownloadRequest = { figureIds: [...figureIds], format };
        try {
          const file = await client.postFile(`/api/contents/${encodeURIComponent(contentId)}/figures/download`, body, {
            ...(options.signal === undefined ? {} : { signal: options.signal }),
            maxBytes: FIGURE_DOWNLOAD_MAX_BYTES,
            acceptPrefix: figureIds.length === 1 ? "image/" : "application/zip",
          });
          options.onSaving?.();
          const desktop = await isDesktop();
          const saved = await exportSaver().save(file);
          if (saved === undefined) return { kind: "dismissed" };
          toast.show({ tone: "success", message: t(desktop ? "figures.download.saved" : "figures.download.started", { filename: saved }) });
          return { kind: "saved", filename: saved };
        } catch (error) {
          if (isAbort(error) || options.signal?.aborted === true) return { kind: "aborted" };
          if (error instanceof ApiError && error.error.code === "not_found") {
            void queryClient.invalidateQueries({ queryKey: contentKeys.figures(contentId) });
            toast.show({ tone: "info", message: t("figures.download.missing") });
            return { kind: "missing" };
          }
          return { kind: "failed", message: figureDownloadErrorText(error, t) };
        }
      },
    }),
    [client, contentId, queryClient, t, toast],
  );
}
