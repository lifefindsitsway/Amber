import { monotonicFactory } from "ulid";
import { sanitizeCacheStem } from "../../shared/cache-file-name.ts";
import { CACHE_FILE_NAME_MAX_CHARS, FIGURE_DOWNLOAD_CONCURRENCY, FIGURE_DOWNLOAD_MAX_BYTES } from "../../shared/defaults.ts";
import type { FigureDownloadFormat, FigureDownloadRequest } from "../../shared/dto/figure.ts";
import { exportFile } from "../../shared/i18n/zh-CN/export-file.ts";
import { formatBytes } from "../../shared/units.ts";
import type { Content } from "../domain/content.ts";
import { amberError } from "../domain/errors.ts";
import { fillText } from "../domain/export/markdown.ts";
import { durationText, markdownTime } from "../domain/export/time-format.ts";
import { checkZip, zipStream, type ZipEntry } from "../domain/export/zip.ts";
import type { ContentFigure } from "../domain/figure.ts";
import type { RequestPrincipal } from "../domain/user.ts";
import { FairSemaphore } from "../pipeline/fair-semaphore.ts";
import type { FileStore } from "../ports/file-store.ts";
import type { LocalMediaIngest } from "../ports/local-media-ingest.ts";
import type { Logger } from "../ports/logger.ts";
import type { Repository, RepositoryScope } from "../ports/repository.ts";
import { titleOf } from "./export.ts";
import { FIGURE_SCRATCH_DIR, type FigureImageProcessor } from "./figure-images.ts";

export interface FigureDownloadServiceOptions {
  repository: Repository;
  ingest: Pick<LocalMediaIngest, "convertImage">;
  /** The process's image processor: each conversion holds one of its decoding slots. */
  images: Pick<FigureImageProcessor, "withSlot">;
  /** The data directory's store; each download works in its own directory under `FIGURE_SCRATCH_DIR`. */
  files: Pick<FileStore, "writeAtomic" | "read" | "remove" | "pathOf">;
  newId?: () => string;
  now?: () => number;
  logger?: Logger;
  /** False until the start-up sweep has emptied the scratch area (`conflict.starting_up`). Absent means ready. */
  backgroundReady?: () => boolean;
  /** Downloads prepared at once across the instance; `FIGURE_DOWNLOAD_CONCURRENCY` by default. */
  concurrency?: number;
  /** Largest file sent (the image, or the whole ZIP); `FIGURE_DOWNLOAD_MAX_BYTES` by default. */
  maxBytes?: number;
}

/** A prepared download: its size is final and known before the first byte goes out. */
export interface FigureDownloadFile {
  /** File name with extension, before `filename*` encoding. */
  filename: string;
  contentType: "image/png" | "image/jpeg" | "application/zip";
  /** Exact length of `body`. */
  size: number;
  /**
   * The bytes, read from the job directory as they are sent. The job directory and the
   * download slot are given back when the body ends, fails or is abandoned, or when the
   * request's signal aborts, whichever comes first.
   */
  body: AsyncIterable<Uint8Array>;
}

const FORMATS: Readonly<Record<FigureDownloadFormat, { extension: string; contentType: "image/png" | "image/jpeg" }>> = {
  png: { extension: "png", contentType: "image/png" },
  jpeg: { extension: "jpg", contentType: "image/jpeg" },
};

/** Entry numbers are zero-padded to at least this many digits, like the images of a figure export. */
const ENTRY_NUMBER_DIGITS = 3;

const MS_PER_HOUR = 3_600_000;

function notFound(): never {
  throw amberError("not_found", "figure not found");
}

function startingUp(): never {
  throw amberError("conflict", "start-up sweep still running", { code: "conflict.starting_up" });
}

function tooLarge(size: number, limit: number): never {
  throw amberError("invalid_request", `the figure download would be ${size} bytes, over ${limit}`, {
    code: "invalid_request.figure_download_too_large",
    params: { limit: formatBytes(limit) },
    details: { limit },
  });
}

function ownedContent(scope: RepositoryScope, owner: string, contentId: string): Content {
  const content = scope.contents.get(owner, contentId);
  if (content === undefined) {
    throw amberError("not_found", "content not found");
  }
  return content;
}

/** `mm:ss`, or `h:mm:ss` from the first hour on, with a separator a file name may hold. */
function captureTime(ms: number): string {
  const clock = ms < MS_PER_HOUR ? markdownTime(ms) : durationText(ms);
  return clock.replaceAll(":", exportFile.figureDownload.timeSeparator);
}

/**
 * What a figure is called in a file name: a capture by its time, otherwise the first line of
 * its caption that is not blank, otherwise a generic word; always cleaned for a file name.
 */
export function figureFileName(figure: Pick<ContentFigure, "capturedAtMs" | "caption">): string {
  const untitled = exportFile.figureDownload.untitled;
  if (figure.capturedAtMs !== undefined) {
    return sanitizeCacheStem(fillText(exportFile.figureDownload.capture, { time: captureTime(figure.capturedAtMs) })) ?? untitled;
  }
  const line = figure.caption
    ?.split(/\r\n|[\n\r\u2028\u2029]/u)
    .map((text) => text.trim())
    .find((text) => text !== "");
  return (line === undefined ? undefined : sanitizeCacheStem(line)) ?? untitled;
}

/**
 * `<title> <name>`, each part already cleaned, then cleaned and capped as a whole. A long title
 * is shortened first, so the name after it survives, but never below half the cap.
 */
function joinedName(title: string, name: string): string {
  const titleRoom = Math.max(Math.floor(CACHE_FILE_NAME_MAX_CHARS / 2), CACHE_FILE_NAME_MAX_CHARS - 1 - [...name].length);
  const shortTitle = sanitizeCacheStem([...title].slice(0, titleRoom).join("")) ?? "";
  return sanitizeCacheStem(`${shortTitle} ${name}`) ?? name;
}

/** The ZIP entry of the `number`th figure (from 1): one path segment, numbered so names never collide. */
function entryName(number: number, name: string, extension: string): string {
  return `${String(number).padStart(ENTRY_NUMBER_DIGITS, "0")} ${name}.${extension}`;
}

async function readAll(stream: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

/**
 * Figures downloaded as PNG or JPEG. Stored figures are WebP; each download converts them in a
 * job directory of the figure scratch area and sends the result: the image itself for one id,
 * a stored (uncompressed) ZIP in request order for several.
 *
 * Resources stay bounded whatever the request: at most `concurrency` downloads are prepared at
 * once across the instance, users taking turns, and a request that goes away leaves the queue;
 * the images are read in one short transaction and go to disk at once, so memory holds about
 * one image while converting and sending; each conversion takes one of the process's image
 * decoding slots, like a capture or an upload; and the output is held against `maxBytes`
 * before the first byte is sent, so a refusal is still an ordinary error. The download slot is
 * held until the job directory is gone, since that directory's disk use is what the slot
 * bounds.
 */
export class FigureDownloadService {
  private readonly options: FigureDownloadServiceOptions;
  private readonly slots: FairSemaphore;
  private readonly newId: () => string;
  private readonly now: () => number;

  constructor(options: FigureDownloadServiceOptions) {
    this.options = options;
    const limit = options.concurrency ?? FIGURE_DOWNLOAD_CONCURRENCY;
    this.slots = new FairSemaphore(() => limit);
    this.newId = options.newId ?? monotonicFactory();
    this.now = options.now ?? Date.now;
  }

  /** Downloads holding a slot right now, for tests and diagnostics. */
  get inFlight(): number {
    return this.slots.inFlight;
  }

  /**
   * Checks the Content (`not_found`) and the start-up sweep (`conflict.starting_up`), waits for
   * a slot, then reads, converts and measures every figure. Any id that is not a live figure of
   * this user's Content is `not_found` and nothing is converted; any conversion failure fails
   * the whole download. Aborting `signal` (the client went away) stops wherever it is.
   */
  async download(principal: RequestPrincipal, contentId: string, request: FigureDownloadRequest, signal: AbortSignal): Promise<FigureDownloadFile> {
    const owner = principal.userId;
    this.options.repository.withTransaction((scope) => ownedContent(scope, owner, contentId));
    if (this.options.backgroundReady?.() === false) startingUp();
    const release = await this.slots.acquire({ key: `figure-download:${owner}`, createdAt: 0 }, signal);
    const job = `${FIGURE_SCRATCH_DIR}/${this.newId()}`;
    let finished: Promise<void> | undefined;
    const finish = (): Promise<void> => {
      finished ??= (async () => {
        signal.removeEventListener("abort", onAbort);
        try {
          await this.options.files.remove(job);
        } catch (error) {
          this.options.logger?.warn("figure_download_cleanup_failed", { message: String(error) });
        } finally {
          release();
        }
      })();
      return finished;
    };
    let body: GuardedBody | undefined;
    // Once the body is being read, the stream's own teardown closes the open file first and
    // then cleans up (`return`); removing the directory under an open file fails on Windows.
    const onAbort = (): void => {
      if (body?.started !== true) void finish();
    };
    try {
      const prepared = await this.prepare(owner, contentId, request, job, signal);
      signal.throwIfAborted();
      signal.addEventListener("abort", onAbort, { once: true });
      body = guarded(prepared.body, finish);
      return { ...prepared, body };
    } catch (error) {
      await finish();
      throw error;
    }
  }

  private async prepare(owner: string, contentId: string, request: FigureDownloadRequest, job: string, signal: AbortSignal): Promise<FigureDownloadFile> {
    const { files, ingest, images } = this.options;
    const format = FORMATS[request.format];
    const snapshot = this.options.repository.withTransaction((scope) => {
      // Again: the Content may have gone to the trash while this request waited for its turn.
      const content = ownedContent(scope, owner, contentId);
      const figures = request.figureIds.map((id) => {
        const figure = scope.figures.get(owner, id);
        if (figure === undefined || figure.contentId !== contentId || figure.deletedAt !== undefined) notFound();
        return { name: figureFileName(figure), bytes: scope.figures.getImage(owner, id) ?? notFound() };
      });
      return { title: titleOf(scope, owner, content), figures };
    });
    const names = snapshot.figures.map((figure) => figure.name);
    const sources: string[] = [];
    for (const [index, figure] of snapshot.figures.entries()) {
      signal.throwIfAborted();
      const ref = `${job}/${index + 1}.webp`;
      await files.writeAtomic(ref, figure.bytes);
      sources.push(ref);
    }
    // The bytes are on disk now; nothing keeps the whole batch in memory while converting.
    snapshot.figures.length = 0;

    const maxBytes = this.options.maxBytes ?? FIGURE_DOWNLOAD_MAX_BYTES;
    const outputs: Array<{ ref: string; size: number }> = [];
    // The size so far: one image's file, or the archive of the images converted so far. It only
    // grows, so the download is refused as soon as it passes the cap, not after converting all.
    const sizeSoFar = (): number =>
      sources.length === 1
        ? (outputs[0]?.size ?? 0)
        : checkZip(outputs.map((output, index) => ({ name: entryName(index + 1, names[index] as string, format.extension), size: output.size })));
    for (const [index, source] of sources.entries()) {
      signal.throwIfAborted();
      const ref = `${job}/${index + 1}.${format.extension}`;
      const input = { path: files.pathOf(source) };
      const stored = await files.writeAtomic(ref, async (partialPath) => {
        await images.withSlot(owner, signal, () => ingest.convertImage(input, { path: partialPath }, request.format, signal));
      });
      outputs.push({ ref, size: stored.sizeBytes });
      const size = sizeSoFar();
      if (size > maxBytes) tooLarge(size, maxBytes);
      // Only to keep the directory small; whatever stays goes with the directory at the end.
      await files.remove(source).catch(() => undefined);
    }

    const title = sanitizeCacheStem(snapshot.title ?? "") ?? exportFile.untitled;
    if (outputs.length === 1) {
      const [output] = outputs as [{ ref: string; size: number }];
      if (output.size > maxBytes) tooLarge(output.size, maxBytes);
      return {
        filename: `${joinedName(title, names[0] as string)}.${format.extension}`,
        contentType: format.contentType,
        size: output.size,
        body: files.read(output.ref),
      };
    }
    const entries = outputs.map((output, index) => ({ name: entryName(index + 1, names[index] as string, format.extension), ref: output.ref, size: output.size }));
    const size = checkZip(entries);
    if (size > maxBytes) tooLarge(size, maxBytes);
    // Each entry's bytes are read only when the archive reaches it.
    async function* zipEntries(): AsyncGenerator<ZipEntry> {
      for (const entry of entries) {
        yield { name: entry.name, data: await readAll(files.read(entry.ref)) };
      }
    }
    return {
      filename: `${joinedName(title, exportFile.figureDownload.zip)}.zip`,
      contentType: "application/zip",
      size,
      body: zipStream(zipEntries(), { modifiedAt: this.now() }),
    };
  }
}

/**
 * The body with the clean-up attached. A generator that was never started skips its `finally`
 * when returned, so the iterator is written out: `return` (a reader that stops early, such as
 * a destroyed response stream) cleans up whether or not reading began.
 */
interface GuardedBody extends AsyncIterable<Uint8Array> {
  /** Whether reading has begun; from then on the reader's teardown does the clean-up. */
  readonly started: boolean;
}

function guarded(body: AsyncIterable<Uint8Array>, finish: () => Promise<void>): GuardedBody {
  return {
    started: false,
    [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
      (this as { started: boolean }).started = true;
      const inner = body[Symbol.asyncIterator]();
      return {
        async next() {
          try {
            const step = await inner.next();
            if (step.done === true) await finish();
            return step;
          } catch (error) {
            await finish();
            throw error;
          }
        },
        async return(value?: unknown) {
          try {
            await inner.return?.(value);
          } finally {
            await finish();
          }
          return { done: true, value: undefined };
        },
      };
    },
  };
}
