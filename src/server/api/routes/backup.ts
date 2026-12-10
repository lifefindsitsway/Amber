import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  backupEstimateDtoSchema,
  backupEstimateRequestSchema,
  backupExportAcceptedDtoSchema,
  backupExportJobDtoSchema,
  backupExportRequestSchema,
  restoreReadinessDtoSchema,
} from "../../../shared/dto/backup.ts";
import { requireAdmin } from "../../application/admin.ts";
import type { BackupExportService } from "../../application/backup-export.ts";
import type { RestoreReadinessService } from "../../application/restore-readiness.ts";
import { contentDisposition } from "../../domain/export/filename.ts";
import { principalOf } from "../auth.ts";
import { parseInput, sendValidated } from "../validation.ts";
import { sendOpened } from "./media.ts";

const jobParamsSchema = z.object({ id: z.string().min(1).max(64) });

/**
 * The backup endpoints. A backup holds the whole library of the instance, so every endpoint
 * is for administrators and checks that before reading its input. The desktop client exports
 * to the file the user picked in the shell's dialog; a server writes the archive into its data
 * directory and hands it to the browser as a download. Restoring is an offline command in both
 * modes and has no endpoint; only the desktop client asks whether its library is fresh.
 */
export function registerBackupRoutes(
  app: FastifyInstance,
  deps: { mode: "server" | "local"; backupExport: BackupExportService; restoreReadiness: RestoreReadinessService },
): void {
  app.post("/api/backup/estimate", async (request, reply) => {
    requireAdmin(principalOf(request));
    const body = parseInput(backupEstimateRequestSchema, request.body, "body");
    return sendValidated(reply, 200, backupEstimateDtoSchema, deps.backupExport.estimate(body));
  });

  // 202: the archive is written after the answer; `GET /backup/exports/:id` reports progress.
  app.post("/api/backup/exports", async (request, reply) => {
    requireAdmin(principalOf(request));
    const body = parseInput(backupExportRequestSchema, request.body, "body");
    const accepted = deps.mode === "server" ? await deps.backupExport.startForDownload(body) : deps.backupExport.start(body);
    return sendValidated(reply, 202, backupExportAcceptedDtoSchema, accepted);
  });

  app.get("/api/backup/exports/:id", async (request, reply) => {
    requireAdmin(principalOf(request));
    const { id } = parseInput(jobParamsSchema, request.params, "params");
    return sendValidated(reply, 200, backupExportJobDtoSchema, deps.backupExport.get(id));
  });

  app.post("/api/backup/exports/:id/cancel", async (request, reply) => {
    requireAdmin(principalOf(request));
    const { id } = parseInput(jobParamsSchema, request.params, "params");
    return sendValidated(reply, 200, backupExportJobDtoSchema, await deps.backupExport.cancel(id));
  });

  if (deps.mode === "server") {
    // A plain link the browser saves to disk itself; a resumed download asks for a range.
    const serve = async (request: FastifyRequest, reply: FastifyReply, withBody: boolean) => {
      requireAdmin(principalOf(request));
      const { id } = parseInput(jobParamsSchema, request.params, "params");
      const file = await deps.backupExport.download(id);
      return sendOpened(request, reply, file, {
        withBody,
        headers: { "Content-Disposition": contentDisposition(file.fileName), "Cache-Control": "no-store" },
        onWholeFileSent: () => file.onWholeFileSent(),
      });
    };
    app.get("/api/backup/exports/:id/file", { exposeHeadRoute: false }, (request, reply) => serve(request, reply, true));
    app.head("/api/backup/exports/:id/file", (request, reply) => serve(request, reply, false));
  } else {
    app.get("/api/backup/restore-readiness", async (request, reply) => {
      requireAdmin(principalOf(request));
      return sendValidated(reply, 200, restoreReadinessDtoSchema, deps.restoreReadiness.get(principalOf(request)));
    });
  }
}
