import multipart from "@fastify/multipart";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { FIGURE_UPLOAD_MAX_BYTES, FIGURE_WIDTH_DEFAULT, FIGURES_PER_CONTENT_MAX } from "../../../../src/shared/defaults.ts";
import { figureDtoSchema, figureListDtoSchema, figurePurgeResultSchema } from "../../../../src/shared/dto/figure.ts";
import { FfmpegMediaIngest } from "../../../../src/server/adapters/media-ingest/ffmpeg-media-ingest.ts";
import { NodeProcessRunner } from "../../../../src/server/adapters/process-runner/node-process-runner.ts";
import { registerFigureRoutes } from "../../../../src/server/api/routes/figures.ts";
import { FIGURE_SCRATCH_DIR } from "../../../../src/server/application/figure-images.ts";
import { FigureService, type FigureServiceOptions } from "../../../../src/server/application/figures.ts";
import type { ContentFigure } from "../../../../src/server/domain/figure.ts";
import { readImageSize, sniffImageType } from "../../../../src/server/domain/figure-image.ts";
import { readZip } from "../../../../src/tooling/zip-reader.ts";
import { childProcessEnv } from "../../../../src/server/ports/process-runner.ts";
import { ffmpeg, patternPng } from "../../../fixtures/media/figure-images.ts";
import { multipartBody } from "../../../fixtures/media/multipart.ts";
import { BOB_TOKEN, createHarness, createLocalContent, LOCAL, LOCAL_TOKEN, type Harness } from "../../../fixtures/pipeline/harness.ts";
import { toolsBinDir } from "../../../fixtures/tools.ts";
import { tempDataDir } from "../../../tools/sqlite.ts";

const auth = { authorization: `Bearer ${LOCAL_TOKEN}` };
const bob = { authorization: `Bearer ${BOB_TOKEN}` };
const open: Harness[] = [];
afterEach(async () => {
  for (const created of open.splice(0)) await created.close();
});

let png: Buffer;
let webp: Buffer;
beforeAll(() => {
  const dir = tempDataDir("amber-figure-route-");
  png = readFileSync(patternPng(dir, 48, 32));
  ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=24x16", "-frames:v", "1", "-c:v", "libwebp", "-f", "webp", join(dir, "stored.webp")]);
  webp = readFileSync(join(dir, "stored.webp"));
});

async function setup(options: Partial<Pick<FigureServiceOptions, "backgroundReady" | "downloadMaxBytes" | "ingest">> = {}) {
  const h = createHarness();
  open.push(h);
  const figures = new FigureService({
    repository: h.repository,
    ingest: new FfmpegMediaIngest({ runner: new NodeProcessRunner(), binDir: toolsBinDir(), env: childProcessEnv(process.env) }),
    media: h.media,
    files: h.media.data,
    newId: h.newId,
    ...options,
  });
  const { app } = await h.app({
    extraRoutes: (instance) => {
      void instance.register(multipart, { throwFileSizeLimit: false });
      registerFigureRoutes(instance, { figures });
    },
  });
  return { h, app, contentId: createLocalContent(h) };
}

const meta = JSON.stringify({ placement: { displayMs: 1200, anchor: null, sortKey: 0 }, widthRatio: 0.4 });

describe("figure routes", () => {
  it("uploads (201), lists, serves the image with a strong cache and 304, patches, deletes and restores", async () => {
    const { app, contentId } = await setup();
    const body = multipartBody([{ name: "meta", data: meta }, { name: "file", filename: "shot.png", data: png }]);
    const created = await app.inject({ method: "POST", url: `/api/contents/${contentId}/figures/upload`, headers: { ...auth, "content-type": body.contentType }, payload: body.stream() });
    expect(created.statusCode).toBe(201);
    const figure = figureDtoSchema.parse(created.json());
    expect(figure).toMatchObject({ source: "upload", widthRatio: 0.4, placement: { displayMs: 1200 }, image: { width: 48, height: 32 } });

    const list = await app.inject({ method: "GET", url: `/api/contents/${contentId}/figures`, headers: auth });
    expect(figureListDtoSchema.parse(list.json())).toMatchObject({ items: [{ id: figure.id }], recentlyDeleted: [], limit: FIGURES_PER_CONTENT_MAX });

    const image = await app.inject({ method: "GET", url: `/api/figures/${figure.id}/image`, headers: auth });
    expect(image.statusCode).toBe(200);
    expect(image.headers).toMatchObject({
      "content-type": "image/webp",
      etag: `"${figure.image.sha256}"`,
      "cache-control": "private, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
    });
    expect(image.rawPayload.length).toBe(figure.image.bytes);
    const again = await app.inject({ method: "GET", url: `/api/figures/${figure.id}/image`, headers: { ...auth, "if-none-match": `"${figure.image.sha256}"` } });
    expect([again.statusCode, again.rawPayload.length]).toEqual([304, 0]);

    const patched = await app.inject({ method: "PATCH", url: `/api/figures/${figure.id}`, headers: auth, payload: { version: 1, caption: "图注" } });
    expect(patched.json()).toMatchObject({ version: 2, caption: "图注" });
    const stale = await app.inject({ method: "PATCH", url: `/api/figures/${figure.id}`, headers: auth, payload: { version: 1, caption: "x" } });
    expect([stale.statusCode, stale.json().error]).toEqual([409, expect.objectContaining({ code: "conflict.figure_changed", details: { currentVersion: 2 } })]);

    const deleted = await app.inject({ method: "DELETE", url: `/api/figures/${figure.id}`, headers: auth });
    expect(deleted.json()).toMatchObject({ version: 3, deletedAt: expect.any(Number) });
    expect((await app.inject({ method: "DELETE", url: `/api/figures/${figure.id}`, headers: auth })).json()).toEqual(deleted.json());
    const restored = await app.inject({ method: "POST", url: `/api/figures/${figure.id}/restore`, headers: auth });
    expect(restored.statusCode).toBe(200);
    expect(restored.json().deletedAt).toBeUndefined();
  });

  // Over a real socket the request's own `close` fires as soon as its body is read; only the
  // response's marks a client that went away. In-process injection does not show the difference.
  it("keeps working on an upload over a real connection after its body was read", async () => {
    const { app, contentId } = await setup();
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    if (address === null || typeof address === "string") throw new Error("not listening");
    const form = new FormData();
    form.append("meta", meta);
    form.append("file", new Blob([new Uint8Array(png)]), "shot.png");
    const response = await fetch(`http://127.0.0.1:${address.port}/api/contents/${contentId}/figures/upload`, { method: "POST", headers: auth, body: form });
    expect(response.status).toBe(201);
    expect(figureDtoSchema.parse(await response.json()).image).toMatchObject({ width: 48, height: 32 });
  });

  it("refuses an image over the upload limit with figure_image too_large", async () => {
    const { app, contentId } = await setup();
    const body = multipartBody([{ name: "meta", data: meta }, { name: "file", filename: "big.png", data: Buffer.concat([png, Buffer.alloc(FIGURE_UPLOAD_MAX_BYTES)]) }]);
    const response = await app.inject({ method: "POST", url: `/api/contents/${contentId}/figures/upload`, headers: { ...auth, "content-type": body.contentType }, payload: body.stream() });
    expect([response.statusCode, response.json().error]).toEqual([400, expect.objectContaining({ code: "invalid_request.figure_image", details: { reason: "too_large" } })]);
  });

  it("answers 404 to another user before reading the upload", async () => {
    const { app, contentId } = await setup();
    const body = multipartBody([{ name: "meta", data: meta }, { name: "file", filename: "shot.png", data: png }]);
    const response = await app.inject({ method: "POST", url: `/api/contents/${contentId}/figures/upload`, headers: { ...bob, "content-type": body.contentType }, payload: body.stream() });
    expect([response.statusCode, response.json().error.class]).toEqual([404, "not_found"]);
    expect((await app.inject({ method: "GET", url: `/api/contents/${contentId}/figures`, headers: bob })).statusCode).toBe(404);
  });
});

/** A stored figure inserted directly, with a real WebP. */
function seedFigure(h: Harness, contentId: string, overrides: Partial<ContentFigure> = {}): ContentFigure {
  const figure: ContentFigure = {
    id: h.newId(),
    contentId,
    userId: LOCAL.userId,
    source: "upload",
    displayMs: 0,
    sortKey: 0,
    widthRatio: FIGURE_WIDTH_DEFAULT,
    image: { width: 24, height: 16, bytes: webp.length, sha256: "0".repeat(64) },
    version: 1,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
  h.repository.withTransaction((scope) => scope.figures.insert(figure, new Uint8Array(webp)));
  return figure;
}

const ids = (count: number): string[] => Array.from({ length: count }, (_, index) => `01FIGURE${String(index).padStart(4, "0")}`);

describe("figure download route", () => {
  it("sends one figure as the image itself, with its name, type and length", async () => {
    const { h, app, contentId } = await setup();
    h.repository.withTransaction((scope) => scope.contents.setCustomTitle(LOCAL.userId, contentId, "第一讲", 2));
    const figure = seedFigure(h, contentId, { source: "capture", capturedAtMs: 61_000 });
    for (const [format, type, extension] of [["png", "image/png", "png"], ["jpeg", "image/jpeg", "jpg"]] as const) {
      const response = await app.inject({ method: "POST", url: `/api/contents/${contentId}/figures/download`, headers: auth, payload: { figureIds: [figure.id], format } });
      expect(response.statusCode).toBe(200);
      expect(response.headers).toMatchObject({
        "content-type": type,
        "content-length": String(response.rawPayload.length),
        "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(`第一讲 截图 01-01.${extension}`)}`,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      expect([sniffImageType(response.rawPayload), readImageSize(response.rawPayload, format)]).toEqual([format, { width: 24, height: 16 }]);
    }
  });

  it("sends several figures as a ZIP in request order", async () => {
    const { h, app, contentId } = await setup();
    const first = seedFigure(h, contentId, { caption: "后" });
    const second = seedFigure(h, contentId, { caption: "前" });
    const response = await app.inject({ method: "POST", url: `/api/contents/${contentId}/figures/download`, headers: auth, payload: { figureIds: [second.id, first.id], format: "png" } });
    expect(response.statusCode).toBe(200);
    expect(response.headers).toMatchObject({
      "content-type": "application/zip",
      "content-length": String(response.rawPayload.length),
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent("未命名 图片.zip")}`,
    });
    expect(readZip(response.rawPayload).map((entry) => entry.name)).toEqual(["001 前.png", "002 后.png"]);
  });

  it("refuses bad bodies with invalid_request, foreign or missing figures with not_found, an oversized output and an early start", async () => {
    const { h, app, contentId } = await setup({ downloadMaxBytes: 1 });
    const figure = seedFigure(h, contentId);
    const post = (payload: unknown, headers: Record<string, string> = auth, content = contentId) =>
      app.inject({ method: "POST", url: `/api/contents/${content}/figures/download`, headers, ...(payload === undefined ? {} : { payload: payload as object }) });
    for (const payload of [
      undefined,
      {},
      { figureIds: [], format: "png" },
      { figureIds: [figure.id, figure.id], format: "png" },
      { figureIds: ids(FIGURES_PER_CONTENT_MAX + 1), format: "png" },
      { figureIds: [figure.id], format: "webp" },
      { figureIds: [figure.id] },
      { figureIds: [figure.id], format: "png", extra: true },
    ]) {
      const response = await post(payload);
      expect([JSON.stringify(payload), response.statusCode, response.json().error.class]).toEqual([JSON.stringify(payload), 400, "invalid_request"]);
    }
    // The cap itself is allowed: a hundred ids reach the service, which finds them missing.
    expect((await post({ figureIds: ids(FIGURES_PER_CONTENT_MAX), format: "png" })).statusCode).toBe(404);
    const deleted = seedFigure(h, contentId, { deletedAt: 5, version: 2 });
    for (const response of [await post({ figureIds: [figure.id, deleted.id], format: "png" }), await post({ figureIds: [figure.id], format: "png" }, bob), await post({ figureIds: [figure.id], format: "png" }, auth, createLocalContent(h))]) {
      expect([response.statusCode, response.json().error.code]).toEqual([404, "not_found"]);
    }
    const tooLarge = await post({ figureIds: [figure.id], format: "png" });
    expect([tooLarge.statusCode, tooLarge.json().error]).toEqual([400, expect.objectContaining({ code: "invalid_request.figure_download_too_large", details: { limit: 1 } })]);

    const starting = await setup({ backgroundReady: () => false });
    const early = seedFigure(starting.h, starting.contentId);
    const response = await starting.app.inject({ method: "POST", url: `/api/contents/${starting.contentId}/figures/download`, headers: auth, payload: { figureIds: [early.id], format: "png" } });
    expect([response.statusCode, response.json().error.code]).toEqual([409, "conflict.starting_up"]);
  });
});

describe("figure download over a real connection", () => {
  it("stops the conversion and removes the job when the client goes away", async () => {
    let aborted = false;
    let started = false;
    class HangingIngest extends FfmpegMediaIngest {
      override async convertImage(_input: { path: string }, _output: { path: string }, _format: "png" | "jpeg", signal: AbortSignal): Promise<never> {
        started = true;
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            aborted = true;
            reject(signal.reason as Error);
          }, { once: true });
        });
      }
    }
    const { h, app, contentId } = await setup({ ingest: new HangingIngest({ runner: new NodeProcessRunner(), binDir: toolsBinDir(), env: childProcessEnv(process.env) }) });
    const figure = seedFigure(h, contentId);
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    if (address === null || typeof address === "string") throw new Error("not listening");
    const client = new AbortController();
    const request = fetch(`http://127.0.0.1:${address.port}/api/contents/${contentId}/figures/download`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ figureIds: [figure.id], format: "png" }),
      signal: client.signal,
    }).catch(() => "gone");
    for (let attempt = 0; attempt < 400 && !started; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(started).toBe(true);
    client.abort();
    expect(await request).toBe("gone");
    const scratch = join(h.dir, FIGURE_SCRATCH_DIR);
    const left = () => (existsSync(scratch) ? readdirSync(scratch) : []);
    for (let attempt = 0; attempt < 400 && (!aborted || left().length > 0); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    expect([aborted, left()]).toEqual([true, []]);
  });
});

describe("figure purge and versioned restore routes", () => {
  it("purges what was confirmed and reports every id in one group", async () => {
    const { h, app, contentId } = await setup();
    const gone = seedFigure(h, contentId, { deletedAt: Date.now() - 1000, version: 2 });
    const live = seedFigure(h, contentId);
    const response = await app.inject({
      method: "POST",
      url: `/api/contents/${contentId}/figures/purge`,
      headers: auth,
      payload: { figures: [{ id: gone.id, version: 2 }, { id: live.id, version: 1 }, { id: "01NOSUCHFIGURE", version: 1 }] },
    });
    expect(response.statusCode).toBe(200);
    expect(figurePurgeResultSchema.parse(response.json())).toEqual({ purgedIds: [gone.id], liveIds: [live.id], changedIds: [], missingIds: ["01NOSUCHFIGURE"] });
    expect((await app.inject({ method: "GET", url: `/api/figures/${gone.id}/image`, headers: auth })).statusCode).toBe(404);
  });

  it("refuses bad purge bodies, and another user's Content with not_found", async () => {
    const { h, app, contentId } = await setup();
    const gone = seedFigure(h, contentId, { deletedAt: Date.now() - 1000, version: 2 });
    for (const payload of [
      undefined,
      { figures: [] },
      { figures: [{ id: gone.id, version: 2 }, { id: gone.id, version: 1 }] },
      { figures: ids(FIGURES_PER_CONTENT_MAX + 1).map((id) => ({ id, version: 1 })) },
      { figures: [{ id: gone.id }] },
      { figures: [{ id: gone.id, version: 0 }] },
      { figures: [gone.id] },
    ]) {
      const response = await app.inject({ method: "POST", url: `/api/contents/${contentId}/figures/purge`, headers: auth, ...(payload === undefined ? {} : { payload }) });
      expect([String(JSON.stringify(payload)).slice(0, 80), response.statusCode, response.json().error.class]).toEqual([String(JSON.stringify(payload)).slice(0, 80), 400, "invalid_request"]);
    }
    const foreign = await app.inject({ method: "POST", url: `/api/contents/${contentId}/figures/purge`, headers: bob, payload: { figures: [{ id: gone.id, version: 2 }] } });
    expect([foreign.statusCode, foreign.json().error.code]).toEqual([404, "not_found"]);
    h.repository.withTransaction((scope) => expect(scope.figures.get(LOCAL.userId, gone.id)).toBeDefined());
  });

  it("restores without a body as before, and with a version only at that version", async () => {
    const { h, app, contentId } = await setup();
    const restore = (id: string, payload?: unknown, headers: Record<string, string> = auth) =>
      app.inject({ method: "POST", url: `/api/figures/${id}/restore`, headers, ...(payload === undefined ? {} : { payload: payload as object }) });
    const plain = seedFigure(h, contentId, { deletedAt: Date.now() - 1000, version: 2 });
    // No body and no content type at all, like the existing client sends.
    const bare = await restore(plain.id);
    expect([bare.statusCode, bare.json().version, bare.json().deletedAt]).toEqual([200, 3, undefined]);
    expect((await restore(plain.id)).statusCode).toBe(200);

    const versioned = seedFigure(h, contentId, { deletedAt: Date.now() - 1000, version: 2 });
    expect((await restore(versioned.id, {})).statusCode).toBe(200);
    const other = seedFigure(h, contentId, { deletedAt: Date.now() - 1000, version: 2 });
    const stale = await restore(other.id, { version: 1 });
    expect([stale.statusCode, stale.json().error]).toEqual([409, expect.objectContaining({ code: "conflict.figure_changed", details: { currentVersion: 2 } })]);
    for (const payload of [{ version: "2" }, { version: 0 }, { version: 2, extra: 1 }]) {
      expect([JSON.stringify(payload), (await restore(other.id, payload)).statusCode]).toEqual([JSON.stringify(payload), 400]);
    }
    const ok = await restore(other.id, { version: 2 });
    expect([ok.statusCode, ok.json().version, ok.json().deletedAt]).toEqual([200, 3, undefined]);
    expect((await restore(other.id, { version: 2 }, bob)).json().error.code).toBe("not_found.figure_purged");
  });
});
