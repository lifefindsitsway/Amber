import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { Readable } from "node:stream";
import { z } from "zod";
import type { MediaAssetService, OpenedMedia } from "../../application/media-assets.ts";
import { amberError } from "../../domain/errors.ts";
import { contentDisposition } from "../../domain/export/filename.ts";
import { principalOf } from "../auth.ts";
import { decideRange } from "../range.ts";
import { watchSessionDuringTransfer } from "../session-watch.ts";
import { parseInput } from "../validation.ts";

const paramsSchema = z.object({ assetId: z.string().min(1).max(64) });

/**
 * Answers a request for an opened file: a single byte range or the whole file, the body
 * only for GET. The file is always closed — by the body stream when it ends or is torn
 * down, otherwise right here. While the body is being sent, a session that lapses (signed
 * out, password changed) aborts the transfer. `onWholeFileSent` runs once a GET without a
 * range delivered the entire file.
 */
export async function sendOpened(
  request: FastifyRequest,
  reply: FastifyReply,
  file: OpenedMedia,
  options: { withBody: boolean; headers?: Record<string, string>; onWholeFileSent?: () => void },
): Promise<FastifyReply> {
  let handedOver = false;
  try {
    const decision = decideRange(request.headers.range, file.sizeBytes);
    reply.header("Accept-Ranges", "bytes");
    if (decision.kind === "unsatisfiable") {
      reply.header("Content-Range", `bytes */${file.sizeBytes}`);
      throw amberError("invalid_request", "range not satisfiable", { code: "invalid_request.range_not_satisfiable" });
    }
    reply.header("Content-Type", file.mimeType).headers(options.headers ?? {});
    const range = decision.kind === "partial" ? { start: decision.start, end: decision.end } : undefined;
    const length = range === undefined ? file.sizeBytes : range.end - range.start + 1;
    reply.code(range === undefined ? 200 : 206).header("Content-Length", String(length));
    if (range !== undefined) {
      reply.header("Content-Range", `bytes ${range.start}-${range.end}/${file.sizeBytes}`);
    }
    if (!options.withBody || length === 0) {
      return await reply.send();
    }
    const body = Readable.from(file.read(range));
    handedOver = true;
    const stop = watchSessionDuringTransfer(request, () => {
      body.destroy();
      reply.raw.destroy();
    });
    // Closed on whichever ends first: a client gone while the file was being opened has
    // already fired `close`, and a body destroyed unread never closes the handle itself.
    let closed = false;
    const closeFile = (): void => {
      if (!closed) {
        closed = true;
        stop();
        void file.close();
      }
    };
    body.once("close", closeFile);
    reply.raw.once("close", closeFile);
    if (range === undefined && options.onWholeFileSent !== undefined) {
      const onWholeFileSent = options.onWholeFileSent;
      reply.raw.once("close", () => {
        if (reply.raw.writableFinished) onWholeFileSent();
      });
    }
    if (reply.raw.destroyed) {
      closeFile();
      body.destroy();
      return reply;
    }
    return await reply.send(body);
  } finally {
    if (!handedOver) {
      await file.close();
    }
  }
}

/**
 * `GET / HEAD /api/media/:assetId` [server]: the browser's `<video>` streams uploads and
 * caches with a session cookie and seeks with single byte ranges.
 */
export function registerMediaPlaybackRoutes(app: FastifyInstance, deps: { media: MediaAssetService }): void {
  const serve = async (request: FastifyRequest, reply: FastifyReply, withBody: boolean) => {
    const { assetId } = parseInput(paramsSchema, request.params, "params");
    return sendOpened(request, reply, await deps.media.playable(principalOf(request), assetId), { withBody });
  };
  app.get("/api/media/:assetId", { exposeHeadRoute: false }, (request, reply) => serve(request, reply, true));
  app.head("/api/media/:assetId", (request, reply) => serve(request, reply, false));
}

/**
 * `GET / HEAD /api/media/:assetId/download` [server]: the browser saves the file itself, so
 * it goes out as an attachment under its file name; a resumed download asks for a range.
 * Nothing in the answer names where the file lies on the server.
 */
export function registerMediaDownloadRoutes(app: FastifyInstance, deps: { media: MediaAssetService }): void {
  const serve = async (request: FastifyRequest, reply: FastifyReply, withBody: boolean) => {
    const { assetId } = parseInput(paramsSchema, request.params, "params");
    const file = await deps.media.downloadable(principalOf(request), assetId);
    return sendOpened(request, reply, file, { withBody, headers: { "Content-Disposition": contentDisposition(file.fileName), "Cache-Control": "no-store" } });
  };
  app.get("/api/media/:assetId/download", { exposeHeadRoute: false }, (request, reply) => serve(request, reply, true));
  app.head("/api/media/:assetId/download", (request, reply) => serve(request, reply, false));
}

/** `DELETE /api/media/:assetId` (both modes): 204, per-kind semantics in the service. */
export function registerMediaDeleteRoute(app: FastifyInstance, deps: { media: MediaAssetService }): void {
  app.delete("/api/media/:assetId", async (request, reply) => {
    const { assetId } = parseInput(paramsSchema, request.params, "params");
    await deps.media.delete(principalOf(request), assetId);
    return reply.code(204).send();
  });
}
