import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { mediaAssetDtoSchema } from "../../../shared/dto/content.ts";
import { cacheLocationDtoSchema, cacheLocationPutSchema, relinkRequestSchema, saveGrantDtoSchema } from "../../../shared/dto/local-media.ts";
import {
  burnOutputListDtoSchema,
  burnRequestSchema,
  cacheMediaInspectDtoSchema,
  cacheMediaInspectRequestSchema,
  cacheMediaQualitiesDtoSchema,
  cacheMediaRequestSchema,
} from "../../../shared/dto/media.ts";
import { taskAcceptedDtoSchema } from "../../../shared/dto/task.ts";
import type { CacheHoldService } from "../../application/cache-holds.ts";
import type { CacheRootService } from "../../application/cache-root.ts";
import type { ClientMediaTaskService } from "../../application/client-media-tasks.ts";
import type { MediaAssetService } from "../../application/media-assets.ts";
import type { RelinkService } from "../../application/relink.ts";
import { principalOf } from "../auth.ts";
import { idempotencyKeyOf, parseInput, sendValidated } from "../validation.ts";
import { requestSignal } from "./contents.ts";

const contentParamsSchema = z.object({ id: z.string().min(1).max(64) });
const assetParamsSchema = z.object({ assetId: z.string().min(1).max(64) });

/**
 * Caching a platform video, in both modes: the quality list, the format check and the
 * submission, where the cache lies and how full its volume is, moving it elsewhere, and the
 * interrupted replacements waiting for the user.
 */
export function registerCacheMediaRoutes(app: FastifyInstance, deps: { clientMedia: ClientMediaTaskService; cacheRoot: CacheRootService; cacheHolds: CacheHoldService }): void {
  // Synchronous like the inspection: the dialog waits for the source's qualities, and closing it stops the probe.
  app.get("/api/contents/:id/cache-media/qualities", async (request, reply) => {
    const { id } = parseInput(contentParamsSchema, request.params, "params");
    return sendValidated(reply, 200, cacheMediaQualitiesDtoSchema, await deps.clientMedia.listCacheQualities(principalOf(request), id, requestSignal(reply)));
  });

  // Synchronous: the format check runs while the dialog waits; a closed dialog stops it.
  app.post("/api/contents/:id/cache-media/inspect", async (request, reply) => {
    const { id } = parseInput(contentParamsSchema, request.params, "params");
    const body = parseInput(cacheMediaInspectRequestSchema, request.body ?? {}, "body");
    return sendValidated(reply, 200, cacheMediaInspectDtoSchema, await deps.clientMedia.inspectCacheMedia(principalOf(request), id, body, requestSignal(reply)));
  });

  app.post("/api/contents/:id/cache-media", async (request, reply) => {
    const { id } = parseInput(contentParamsSchema, request.params, "params");
    const body = parseInput(cacheMediaRequestSchema, request.body ?? {}, "body");
    const result = await deps.clientMedia.cacheMedia(principalOf(request), id, body, idempotencyKeyOf(request));
    return sendValidated(reply, result.status, taskAcceptedDtoSchema, result.body);
  });

  app.get("/api/media/cache-location", async (request, reply) => {
    return sendValidated(reply, 200, cacheLocationDtoSchema, await deps.cacheRoot.status(principalOf(request)));
  });

  // 202: the copy runs on after the answer; the returned status carries its progress.
  app.put("/api/media/cache-location", async (request, reply) => {
    const body = parseInput(cacheLocationPutSchema, request.body, "body");
    return sendValidated(reply, 202, cacheLocationDtoSchema, await deps.cacheRoot.change(principalOf(request), body));
  });

  for (const action of ["keep", "restore"] as const) {
    app.post(`/api/media/cache-location/holds/:assetId/${action}`, async (request, reply) => {
      const { assetId } = parseInput(assetParamsSchema, request.params, "params");
      await deps.cacheHolds.settle(principalOf(request), assetId, action);
      return reply.code(204).send();
    });
  }
}

/** Burning subtitles into a video and listing the products not yet saved out or removed. */
export function registerBurnRoutes(app: FastifyInstance, deps: { clientMedia: ClientMediaTaskService; media: MediaAssetService }): void {
  app.post("/api/contents/:id/burn", async (request, reply) => {
    const { id } = parseInput(contentParamsSchema, request.params, "params");
    const body = parseInput(burnRequestSchema, request.body, "body");
    const result = await deps.clientMedia.burn(principalOf(request), id, body, idempotencyKeyOf(request));
    return sendValidated(reply, result.status, taskAcceptedDtoSchema, result.body);
  });

  app.get("/api/media/burn-outputs", async (request, reply) => {
    return sendValidated(reply, 200, burnOutputListDtoSchema, deps.media.listBurnOutputs(principalOf(request)));
  });
}

/**
 * The `[client]` media endpoints, registered in local mode only, since each needs the
 * desktop shell: relinking a moved local file and save grants for copying a file out through
 * the shell's save dialog.
 */
export function registerLocalMediaRoutes(app: FastifyInstance, deps: { media: MediaAssetService; relink: RelinkService }): void {
  app.put("/api/media/:assetId/relink", async (request, reply) => {
    const { assetId } = parseInput(assetParamsSchema, request.params, "params");
    const body = parseInput(relinkRequestSchema, request.body, "body");
    return sendValidated(reply, 200, mediaAssetDtoSchema, await deps.relink.relink(principalOf(request), assetId, body, requestSignal(reply)));
  });

  app.post("/api/media/:assetId/save-grant", async (request, reply) => {
    const { assetId } = parseInput(assetParamsSchema, request.params, "params");
    return sendValidated(reply, 200, saveGrantDtoSchema, deps.media.saveGrant(principalOf(request), assetId));
  });
}
