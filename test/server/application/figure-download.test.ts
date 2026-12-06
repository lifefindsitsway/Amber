import { existsSync, readdirSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { FIGURE_DOWNLOAD_CONCURRENCY, FIGURE_PROCESS_CONCURRENCY, FIGURE_WIDTH_DEFAULT } from "../../../src/shared/defaults.ts";
import type { FigureDownloadRequest } from "../../../src/shared/dto/figure.ts";
import { formatBytes } from "../../../src/shared/units.ts";
import { FfmpegMediaIngest } from "../../../src/server/adapters/media-ingest/ffmpeg-media-ingest.ts";
import { NodeProcessRunner } from "../../../src/server/adapters/process-runner/node-process-runner.ts";
import { FigureDownloadService, figureFileName, type FigureDownloadFile, type FigureDownloadServiceOptions } from "../../../src/server/application/figure-download.ts";
import { FIGURE_SCRATCH_DIR, FigureImageProcessor } from "../../../src/server/application/figure-images.ts";
import { isAmberError } from "../../../src/server/domain/errors.ts";
import type { ContentFigure } from "../../../src/server/domain/figure.ts";
import { readImageSize, sniffImageType } from "../../../src/server/domain/figure-image.ts";
import type { RequestPrincipal } from "../../../src/server/domain/user.ts";
import type { LocalMediaIngest } from "../../../src/server/ports/local-media-ingest.ts";
import type { Logger } from "../../../src/server/ports/logger.ts";
import { childProcessEnv } from "../../../src/server/ports/process-runner.ts";
import { readZip } from "../../../src/tooling/zip-reader.ts";
import { ffmpeg } from "../../fixtures/media/figure-images.ts";
import { BOB, createHarness, createLocalContent, LOCAL, type Harness } from "../../fixtures/pipeline/harness.ts";
import { toolsBinDir } from "../../fixtures/tools.ts";
import { tempDataDir } from "../../tools/sqlite.ts";

const TITLE = "机器学习第一讲";
const open: Harness[] = [];
afterEach(async () => {
  for (const created of open.splice(0)) await created.close();
});

let opaque: Buffer;
let alpha: Buffer;
beforeAll(() => {
  const dir = tempDataDir("amber-figure-download-samples-");
  ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=24x16", "-frames:v", "1", "-c:v", "libwebp", "-f", "webp", join(dir, "opaque.webp")]);
  ffmpeg(["-f", "lavfi", "-i", "color=c=red@0.5:s=10x6,format=rgba", "-frames:v", "1", "-c:v", "libwebp", "-f", "webp", join(dir, "alpha.webp")]);
  opaque = readFileSync(join(dir, "opaque.webp"));
  alpha = readFileSync(join(dir, "alpha.webp"));
});

const realIngest = (): FfmpegMediaIngest => new FfmpegMediaIngest({ runner: new NodeProcessRunner(), binDir: toolsBinDir(), env: childProcessEnv(process.env) });
const signal = (): AbortSignal => new AbortController().signal;

interface Setup {
  h: Harness;
  contentId: string;
  service: FigureDownloadService;
  images: FigureImageProcessor;
}

function setup(options: Partial<FigureDownloadServiceOptions> & { ingest?: Pick<LocalMediaIngest, "convertImage">; title?: string | undefined } = {}): Setup {
  const h = createHarness();
  open.push(h);
  const contentId = createLocalContent(h);
  const title = "title" in options ? options.title : TITLE;
  if (title !== undefined) h.repository.withTransaction((scope) => scope.contents.setCustomTitle(LOCAL.userId, contentId, title, 2));
  const ingest = options.ingest ?? realIngest();
  const images = new FigureImageProcessor({ ingest: { captureFrame: async () => Promise.reject(new Error("unused")), normalizeImage: async () => Promise.reject(new Error("unused")) }, files: h.media.data, newId: h.newId });
  const service = new FigureDownloadService({ repository: h.repository, ingest, images, files: h.media.data, newId: h.newId, now: () => 1_800_000_000_000, ...options });
  return { h, contentId, service, images };
}

function seed(h: Harness, contentId: string, overrides: Partial<ContentFigure> = {}, bytes: Buffer = opaque): ContentFigure {
  const size = readImageSize(bytes, "webp", { fileBytes: bytes.length }) ?? { width: 1, height: 1 };
  const figure: ContentFigure = {
    id: h.newId(),
    contentId,
    userId: LOCAL.userId,
    source: "upload",
    displayMs: 0,
    sortKey: 0,
    widthRatio: FIGURE_WIDTH_DEFAULT,
    image: { width: size.width, height: size.height, bytes: bytes.length, sha256: "0".repeat(64) },
    version: 1,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
  h.repository.withTransaction((scope) => scope.figures.insert(figure, new Uint8Array(bytes)));
  return figure;
}

async function bytesOf(file: FigureDownloadFile): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of file.body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function failure(promise: Promise<unknown>): Promise<{ code: string; details?: unknown; params?: unknown }> {
  try {
    await promise;
  } catch (error) {
    if (isAmberError(error)) return { code: error.appError.code, ...(error.appError.details === undefined ? {} : { details: error.appError.details }) };
    throw error;
  }
  throw new Error("expected a rejection");
}

function scratchLeft(h: Harness): string[] {
  const dir = join(h.dir, FIGURE_SCRATCH_DIR);
  return existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String) : [];
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const tick = async (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));
async function until(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 400 && !condition(); attempt += 1) await tick();
  expect(condition()).toBe(true);
}

/**
 * A converter the test drives: each call is recorded under the figure it converts (the order
 * of its input files) and waits for `release(label)`; aborting its signal fails it.
 */
function gatedIngest() {
  const calls: string[] = [];
  const gates = new Map<string, () => void>();
  let running = 0;
  let peak = 0;
  const ingest: Pick<LocalMediaIngest, "convertImage"> = {
    async convertImage(input, output, _format, abort) {
      const label = readFileSync(input.path).toString("utf8");
      calls.push(label);
      running += 1;
      peak = Math.max(peak, running);
      try {
        await new Promise<void>((resolve, reject) => {
          gates.set(label, resolve);
          abort.addEventListener("abort", () => reject(abort.reason as Error), { once: true });
        });
        await writeFile(output.path, `converted ${label}`);
        return { width: 1, height: 1, bytes: 1 };
      } finally {
        running -= 1;
      }
    },
  };
  return {
    ingest,
    calls,
    peak: () => peak,
    release: async (label: string) => {
      await until(() => gates.has(label));
      gates.get(label)?.();
      gates.delete(label);
    },
  };
}

describe("FigureDownloadService naming", () => {
  it("names a capture by its time, else the first non-blank caption line, else a generic word", () => {
    expect(figureFileName({ capturedAtMs: 65_400 })).toBe("截图 01-05");
    expect(figureFileName({ capturedAtMs: 3_725_000, caption: "ignored" })).toBe("截图 1-02-05");
    expect(figureFileName({ caption: "\n   \n  黑板上的推导  \n第二行" })).toBe("黑板上的推导");
    expect(figureFileName({ caption: 'a/b\\c:d*e?f"g<h>i|j' })).toBe("abcdefghij");
    expect(figureFileName({ caption: "  ...  " })).toBe("图片");
    expect(figureFileName({ caption: "NUL" })).toBe("NUL_");
    expect(figureFileName({})).toBe("图片");
  });
});

describe("FigureDownloadService", () => {
  it("answers one figure with the converted image itself, named after the title and the figure", async () => {
    const { h, contentId, service } = setup();
    const capture = seed(h, contentId, { source: "capture", capturedAtMs: 65_000 });
    const png = await service.download(LOCAL, contentId, { figureIds: [capture.id], format: "png" }, signal());
    expect([png.filename, png.contentType]).toEqual([`${TITLE} 截图 01-05.png`, "image/png"]);
    const pngBytes = await bytesOf(png);
    expect([pngBytes.length, sniffImageType(pngBytes), readImageSize(pngBytes, "png")]).toEqual([png.size, "png", { width: 24, height: 16 }]);

    const captioned = seed(h, contentId, { caption: "第一行备注\n第二行" }, alpha);
    const jpeg = await service.download(LOCAL, contentId, { figureIds: [captioned.id], format: "jpeg" }, signal());
    expect([jpeg.filename, jpeg.contentType]).toEqual([`${TITLE} 第一行备注.jpg`, "image/jpeg"]);
    const jpegBytes = await bytesOf(jpeg);
    expect([jpegBytes.length, sniffImageType(jpegBytes), readImageSize(jpegBytes, "jpeg")]).toEqual([jpeg.size, "jpeg", { width: 10, height: 6 }]);
    expect(scratchLeft(h)).toEqual([]);
  });

  it("answers several figures with a ZIP in request order, numbered entries keeping equal names apart", async () => {
    const { h, contentId, service } = setup();
    const a = seed(h, contentId, { caption: "重名", displayMs: 1 });
    const b = seed(h, contentId, { caption: "重名", displayMs: 2 });
    const c = seed(h, contentId, { caption: "a/b:c", displayMs: 3 }, alpha);
    const d = seed(h, contentId, { source: "capture", capturedAtMs: 1000, displayMs: 4 });
    const file = await service.download(LOCAL, contentId, { figureIds: [d.id, b.id, c.id, a.id], format: "jpeg" }, signal());
    expect([file.filename, file.contentType]).toEqual([`${TITLE} 图片.zip`, "application/zip"]);
    const bytes = await bytesOf(file);
    expect(bytes.length).toBe(file.size);
    const entries = readZip(bytes);
    expect(entries.map((entry) => entry.name)).toEqual(["001 截图 00-01.jpg", "002 重名.jpg", "003 abc.jpg", "004 重名.jpg"]);
    for (const entry of entries) {
      const data = entry.read();
      expect([entry.name, sniffImageType(data)]).toEqual([entry.name, "jpeg"]);
    }
    expect(readImageSize(entries[2]!.read(), "jpeg")).toEqual({ width: 10, height: 6 });
    expect(scratchLeft(h)).toEqual([]);
  });

  it("cleans the title and the joined name and keeps them within the export name length", async () => {
    const long = "长".repeat(150);
    const cases: Array<{ title: string | undefined; caption?: string; expected: (name: string) => boolean }> = [
      { title: 'a<b>:c"d/e\\f|g?h*i', expected: (name) => name === "abcdefghi 图片.png" },
      { title: "  ..CON..  ", expected: (name) => name === "CON_ 图片.png" },
      { title: undefined, expected: (name) => name === "未命名 图片.png" },
      { title: long, caption: "结尾的备注", expected: (name) => name.endsWith(" 结尾的备注.png") && [...name].length <= 100 + ".png".length },
      { title: long, caption: "注".repeat(150), expected: (name) => name.startsWith("长".repeat(50)) && [...name].length <= 100 + ".png".length },
    ];
    for (const sample of cases) {
      const { h, contentId, service } = setup({ title: sample.title });
      const figure = seed(h, contentId, sample.caption === undefined ? {} : { caption: sample.caption });
      const file = await service.download(LOCAL, contentId, { figureIds: [figure.id], format: "png" }, signal());
      expect([sample.title, file.filename, sample.expected(file.filename)]).toEqual([sample.title, file.filename, true]);
      await bytesOf(file);
    }
  });

  it("answers not_found for a foreign, trashed or other Content and for any id that is not a live figure of it, converting nothing", async () => {
    const tracked = gatedIngest();
    const { h, contentId, service } = setup({ ingest: tracked.ingest });
    const live = seed(h, contentId);
    const deleted = seed(h, contentId, { deletedAt: 5, version: 2 });
    const otherContent = createLocalContent(h);
    const elsewhere = seed(h, otherContent);
    const bobContent = createLocalContent(h, BOB.userId);
    const bobs = seed(h, bobContent, { userId: BOB.userId });
    for (const ids of [[live.id, deleted.id], [elsewhere.id], [live.id, bobs.id], ["01NOSUCHFIGURE"]]) {
      expect(await failure(service.download(LOCAL, contentId, { figureIds: ids, format: "png" }, signal())), ids.join()).toEqual({ code: "not_found" });
    }
    expect(await failure(service.download(BOB, contentId, { figureIds: [live.id], format: "png" }, signal()))).toEqual({ code: "not_found" });
    h.repository.withTransaction((scope) => scope.contents.trash(LOCAL.userId, contentId, 10));
    expect(await failure(service.download(LOCAL, contentId, { figureIds: [live.id], format: "png" }, signal()))).toEqual({ code: "not_found" });
    expect(tracked.calls).toEqual([]);
    expect(scratchLeft(h)).toEqual([]);
    expect(service.inFlight).toBe(0);
  });

  it("waits for the start-up sweep, telling others only not_found", async () => {
    let ready = false;
    const { h, contentId, service } = setup({ backgroundReady: () => ready });
    const figure = seed(h, contentId);
    expect(await failure(service.download(LOCAL, contentId, { figureIds: [figure.id], format: "png" }, signal()))).toEqual({ code: "conflict.starting_up" });
    expect(await failure(service.download(BOB, contentId, { figureIds: [figure.id], format: "png" }, signal()))).toEqual({ code: "not_found" });
    ready = true;
    await bytesOf(await service.download(LOCAL, contentId, { figureIds: [figure.id], format: "png" }, signal()));
  });

  it("refuses an output over the limit before sending anything: the one image, or the whole ZIP", async () => {
    const { h, contentId } = setup();
    const first = seed(h, contentId);
    const second = seed(h, contentId, {}, alpha);
    const measure = (maxBytes?: number) =>
      new FigureDownloadService({ repository: h.repository, ingest: realIngest(), images: new FigureImageProcessor({ ingest: realIngest(), files: h.media.data, newId: h.newId }), files: h.media.data, newId: h.newId, ...(maxBytes === undefined ? {} : { maxBytes }) });
    const single = await measure().download(LOCAL, contentId, { figureIds: [first.id], format: "png" }, signal());
    await bytesOf(single);
    const zip = await measure().download(LOCAL, contentId, { figureIds: [first.id, second.id], format: "png" }, signal());
    await bytesOf(zip);
    expect(zip.size).toBeGreaterThan(single.size);

    const tooLarge = (limit: number) => ({ code: "invalid_request.figure_download_too_large", details: { limit } });
    expect(await failure(measure(single.size - 1).download(LOCAL, contentId, { figureIds: [first.id], format: "png" }, signal()))).toEqual(tooLarge(single.size - 1));
    await bytesOf(await measure(single.size).download(LOCAL, contentId, { figureIds: [first.id], format: "png" }, signal()));
    // Every image fits on its own; only the archive as a whole is over.
    expect(await failure(measure(zip.size - 1).download(LOCAL, contentId, { figureIds: [first.id, second.id], format: "png" }, signal()))).toEqual(tooLarge(zip.size - 1));
    await bytesOf(await measure(zip.size).download(LOCAL, contentId, { figureIds: [first.id, second.id], format: "png" }, signal()));
    expect(scratchLeft(h)).toEqual([]);
  });

  it("stops converting as soon as the output so far passes the limit", async () => {
    const { h, contentId } = setup();
    const ids = [1, 2, 3, 4].map(() => seed(h, contentId).id);
    const real = realIngest();
    let conversions = 0;
    const ingest: Pick<LocalMediaIngest, "convertImage"> = {
      async convertImage(input, output, format, abort) {
        conversions += 1;
        return real.convertImage(input, output, format, abort);
      },
    };
    const service = new FigureDownloadService({ repository: h.repository, ingest, images: new FigureImageProcessor({ ingest: real, files: h.media.data, newId: h.newId }), files: h.media.data, newId: h.newId, maxBytes: 1 });
    expect(await failure(service.download(LOCAL, contentId, { figureIds: ids, format: "png" }, signal()))).toEqual({ code: "invalid_request.figure_download_too_large", details: { limit: 1 } });
    expect(conversions).toBe(1);
    expect(scratchLeft(h)).toEqual([]);
  });

  it("states the limit in the error for the user", async () => {
    const { h, contentId } = setup();
    const figure = seed(h, contentId);
    const service = new FigureDownloadService({ repository: h.repository, ingest: realIngest(), images: new FigureImageProcessor({ ingest: realIngest(), files: h.media.data, newId: h.newId }), files: h.media.data, maxBytes: 1 });
    try {
      await service.download(LOCAL, contentId, { figureIds: [figure.id], format: "png" }, signal());
      throw new Error("expected a rejection");
    } catch (error) {
      if (!isAmberError(error)) throw error;
      expect(error.appError.userMessage).toBe(`所选图片转换后超过 ${formatBytes(1)}，请分批下载`);
    }
  });

  it("prepares FIGURE_DOWNLOAD_CONCURRENCY downloads at once; waiting users take turns", async () => {
    expect(FIGURE_DOWNLOAD_CONCURRENCY).toBe(1);
    const gated = gatedIngest();
    const { h, contentId, service } = setup({ ingest: gated.ingest });
    const bobContent = createLocalContent(h, BOB.userId);
    const mine = [1, 2].map((index) => seed(h, contentId, {}, Buffer.from(`local-${index}`)));
    const bobs = seed(h, bobContent, { userId: BOB.userId }, Buffer.from("bob-1"));
    const start = (who: RequestPrincipal, content: string, id: string) => service.download(who, content, { figureIds: [id], format: "png" }, signal());
    const first = start(LOCAL, contentId, mine[0]!.id);
    await until(() => gated.calls.length === 1);
    const second = start(LOCAL, contentId, mine[1]!.id);
    await tick();
    const third = start(BOB, bobContent, bobs.id);
    await tick();
    expect([service.inFlight, gated.calls]).toEqual([1, ["local-1"]]);
    await gated.release("local-1");
    const firstFile = await first;
    // Still held while the file is being sent: the job directory is what the slot bounds.
    await tick();
    expect(gated.calls).toEqual(["local-1"]);
    expect((await bytesOf(firstFile)).toString()).toBe("converted local-1");
    // Bob, who has not had a turn, goes before the second request of the user who just had one.
    await gated.release("bob-1");
    await bytesOf(await third);
    await gated.release("local-2");
    await bytesOf(await second);
    expect(gated.calls).toEqual(["local-1", "bob-1", "local-2"]);
    expect(service.inFlight).toBe(0);
    expect(scratchLeft(h)).toEqual([]);
  });

  it("leaves the queue when the client goes away while waiting, and stops the conversion when it goes away during it", async () => {
    const gated = gatedIngest();
    const { h, contentId, service } = setup({ ingest: gated.ingest });
    const one = seed(h, contentId, {}, Buffer.from("one"));
    const two = seed(h, contentId, {}, Buffer.from("two"));
    const holder = service.download(LOCAL, contentId, { figureIds: [one.id], format: "png" }, signal());
    await until(() => gated.calls.length === 1);
    const waiting = new AbortController();
    const queued = service.download(LOCAL, contentId, { figureIds: [two.id], format: "png" }, waiting.signal);
    await tick();
    waiting.abort();
    await expect(queued).rejects.toThrow();
    await gated.release("one");
    await bytesOf(await holder);
    expect(gated.calls).toEqual(["one"]);

    const converting = new AbortController();
    const running = service.download(LOCAL, contentId, { figureIds: [one.id, two.id], format: "jpeg" }, converting.signal);
    await until(() => gated.calls.length === 2);
    expect(scratchLeft(h).length).toBeGreaterThan(0);
    converting.abort();
    await expect(running).rejects.toThrow();
    expect(gated.calls).toEqual(["one", "one"]);
    expect(scratchLeft(h)).toEqual([]);
    expect(service.inFlight).toBe(0);
  });

  it("removes the job directory after success, failure, an abandoned body and a client gone before reading", async () => {
    const { h, contentId, service } = setup();
    const figure = seed(h, contentId);
    const request: FigureDownloadRequest = { figureIds: [figure.id, seed(h, contentId).id], format: "png" };

    await bytesOf(await service.download(LOCAL, contentId, request, signal()));
    expect([scratchLeft(h), service.inFlight]).toEqual([[], 0]);

    // A body never read and given up (a destroyed response stream returns its iterator).
    const abandoned = await service.download(LOCAL, contentId, request, signal());
    expect(scratchLeft(h).length).toBeGreaterThan(0);
    await abandoned.body[Symbol.asyncIterator]().return?.();
    expect([scratchLeft(h), service.inFlight]).toEqual([[], 0]);

    // Read part-way, then given up.
    const partial = await service.download(LOCAL, contentId, request, signal());
    const iterator = partial.body[Symbol.asyncIterator]();
    await iterator.next();
    await iterator.return?.();
    expect([scratchLeft(h), service.inFlight]).toEqual([[], 0]);

    // The client went away after the download was prepared, before reading anything.
    const gone = new AbortController();
    await service.download(LOCAL, contentId, request, gone.signal);
    gone.abort();
    await until(() => scratchLeft(h).length === 0 && service.inFlight === 0);

    // A conversion that fails fails the whole download.
    const broken = setup({ ingest: { convertImage: async () => Promise.reject(new Error("tool broke")) } });
    const brokenFigure = seed(broken.h, broken.contentId);
    await expect(broken.service.download(LOCAL, broken.contentId, { figureIds: [brokenFigure.id], format: "png" }, signal())).rejects.toThrow("tool broke");
    expect([scratchLeft(broken.h), broken.service.inFlight]).toEqual([[], 0]);
  });

  it("only logs a job directory it could not remove, and still gives the slot back", async () => {
    const { h, contentId } = setup();
    const figure = seed(h, contentId);
    const warnings: string[] = [];
    const logger: Logger = { debug: () => undefined, info: () => undefined, warn: (message) => warnings.push(message), error: () => undefined, child: () => logger };
    const files = h.media.data;
    const service = new FigureDownloadService({
      repository: h.repository,
      ingest: realIngest(),
      images: new FigureImageProcessor({ ingest: realIngest(), files, newId: h.newId }),
      files: { writeAtomic: files.writeAtomic.bind(files), read: files.read.bind(files), pathOf: files.pathOf.bind(files), remove: async () => Promise.reject(new Error("busy")) },
      logger,
    });
    const file = await service.download(LOCAL, contentId, { figureIds: [figure.id], format: "png" }, signal());
    expect(sniffImageType(await bytesOf(file))).toBe("png");
    expect([warnings, service.inFlight]).toEqual([["figure_download_cleanup_failed"], 0]);
  });

  it("converts one figure at a time, each holding one of the process's image slots", async () => {
    const { h, contentId } = setup();
    const ids = [1, 2, 3].map(() => seed(h, contentId).id);
    let concurrent = 0;
    let peak = 0;
    let insideSlot = 0;
    const real = realIngest();
    const images = new FigureImageProcessor({ ingest: real, files: h.media.data, newId: h.newId, concurrency: FIGURE_PROCESS_CONCURRENCY });
    const ingest: Pick<LocalMediaIngest, "convertImage"> = {
      async convertImage(input, output, format, abort) {
        concurrent += 1;
        peak = Math.max(peak, concurrent);
        if (images.inFlight === 1) insideSlot += 1;
        try {
          return await real.convertImage(input, output, format, abort);
        } finally {
          concurrent -= 1;
        }
      },
    };
    const service = new FigureDownloadService({ repository: h.repository, ingest, images, files: h.media.data, newId: h.newId });
    const file = await service.download(LOCAL, contentId, { figureIds: ids, format: "jpeg" }, signal());
    expect(readZip(await bytesOf(file))).toHaveLength(3);
    expect([peak, insideSlot, images.inFlight]).toEqual([1, 3, 0]);
  });
});
