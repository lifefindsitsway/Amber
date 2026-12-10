import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { monotonicFactory } from "ulid";
import { afterEach, describe, expect, it } from "vitest";
import { backupHeaderSchema } from "../../../../src/shared/backup.ts";
import {
  backupEstimateDtoSchema,
  backupExportAcceptedDtoSchema,
  backupExportJobDtoSchema,
  restoreReadinessDtoSchema,
} from "../../../../src/shared/dto/backup.ts";
import { readArchive } from "../../../fixtures/backup/library.ts";
import { composeLocalStack, type ComposedLocalStack } from "../../../fixtures/server/composed-local-stack.ts";
import { composeServerStack, type ComposedStack } from "../../../fixtures/server/composed-stack.ts";
import { tempDataDir } from "../../../tools/sqlite.ts";

const stacks: ComposedLocalStack[] = [];
afterEach(async () => {
  for (const stack of stacks.splice(0)) await stack.close();
});

async function stack(options: { background?: boolean } = {}): Promise<ComposedLocalStack> {
  const created = await composeLocalStack();
  stacks.push(created);
  if (options.background !== false) await created.composition.startBackground();
  return created;
}

async function settledJob(s: ComposedLocalStack, jobId: string) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const job = backupExportJobDtoSchema.parse((await s.send({ method: "GET", url: `/api/backup/exports/${jobId}` })).json());
    if (job.status !== "running") return job;
    if (Date.now() > deadline) throw new Error("export did not finish");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("backup routes", () => {
  it("export a fresh library end to end through the shell's grant", async () => {
    const s = await stack();
    const estimate = backupEstimateDtoSchema.parse(
      (await s.send({ method: "POST", url: "/api/backup/estimate", payload: { includeOriginals: true, includeCache: false } })).json(),
    );
    expect(estimate.originals).toEqual({ count: 0, bytes: 0, unreadable: [] });
    expect(estimate.database.bytes).toBeGreaterThan(0);

    const target = join(tempDataDir("amber-route-backup-"), "备份.amberbackup");
    const started = await s.send({
      method: "POST",
      url: "/api/backup/exports",
      payload: { grant: s.grant(target, "backup_output"), includeOriginals: true, includeCache: false, uiPreferences: { "amber.notes.color.underline": "blue", other: "x" } },
    });
    expect(started.statusCode).toBe(202);
    const accepted = backupExportAcceptedDtoSchema.parse(started.json());
    expect(accepted.preferencesDropped).toEqual([{ key: "other", reason: "not_allowed" }]);
    const job = await settledJob(s, accepted.jobId);
    expect(job.status).toBe("succeeded");
    expect(job.result?.sizeBytes).toBe(readFileSync(target).length);
    const entries = await readArchive(target);
    const header = backupHeaderSchema.parse(JSON.parse(entries[0]?.bytes.toString("utf8") ?? ""));
    expect(header.uiPreferences).toEqual({ "amber.notes.color.underline": "blue" });
    expect(entries.map((entry) => entry.path)).toEqual(["header.json", "database.sqlite", "manifest.json"]);

    const cancelled = await s.send({ method: "POST", url: `/api/backup/exports/${accepted.jobId}/cancel` });
    expect(backupExportJobDtoSchema.parse(cancelled.json()).status).toBe("succeeded");
    expect((await s.send({ method: "GET", url: "/api/backup/exports/01UNKNOWN" })).statusCode).toBe(404);
  });

  it("refuse an export before the start-up sweep finished, and a missing or stale grant", async () => {
    const s = await stack({ background: false });
    const target = join(tempDataDir("amber-route-backup-"), "a.amberbackup");
    const early = await s.send({ method: "POST", url: "/api/backup/exports", payload: { grant: s.grant(target, "backup_output"), includeOriginals: true, includeCache: false } });
    expect(early.statusCode).toBe(409);
    expect(early.json().error.code).toBe("conflict.starting_up");
    await s.composition.startBackground();

    const missing = await s.send({ method: "POST", url: "/api/backup/exports", payload: { includeOriginals: true, includeCache: false } });
    expect(missing.statusCode).toBe(401);
    expect(missing.json().error.code).toBe("unauthenticated.file_grant");
    const forged = await s.send({
      method: "POST",
      url: "/api/backup/exports",
      payload: { grant: { ...s.grant(target, "backup_output"), expiresAt: Date.now() - 1 }, includeOriginals: true, includeCache: false },
    });
    expect(forged.statusCode).toBe(401);
    expect(forged.json().error.code).toBe("unauthenticated.file_grant");
    expect(existsSync(target)).toBe(false);
  });

  it("report restore readiness: fresh, then the settings a restore would replace", async () => {
    const s = await stack();
    expect(restoreReadinessDtoSchema.parse((await s.send({ method: "GET", url: "/api/backup/restore-readiness" })).json())).toEqual({
      fresh: true,
      nonEmpty: [],
      willReplace: [],
    });
    await s.send({ method: "PATCH", url: "/api/settings", payload: { theme: "dark" } });
    expect(restoreReadinessDtoSchema.parse((await s.send({ method: "GET", url: "/api/backup/restore-readiness" })).json())).toEqual({
      fresh: true,
      nonEmpty: [],
      willReplace: ["appearance"],
    });
  });

  it("restore readiness and the download route exist only where they are used", async () => {
    const local = await stack();
    expect((await local.send({ method: "GET", url: "/api/backup/exports/01X/file" })).statusCode).toBe(404);
    const server = await serverStack();
    expect((await server.send({ method: "GET", url: "/api/backup/restore-readiness" }, server.adminCookie)).statusCode).toBe(404);
  });
});

const serverStacks: ComposedStack[] = [];
afterEach(async () => {
  for (const created of serverStacks.splice(0)) await created.close();
});

async function serverStack(options: { background?: boolean } = {}): Promise<ComposedStack> {
  const created = await composeServerStack();
  serverStacks.push(created);
  if (options.background !== false) await created.composition.startBackground();
  return created;
}

/** An uploaded original of the server's one account, as an upload leaves it: the file under its asset ref, and its rows. */
function seedServerUpload(s: ComposedStack): { assetId: string; bytes: Buffer } {
  const ids = monotonicFactory();
  const userId = s.composition.repository.withTransaction((scope) => scope.users.list()[0]?.id ?? "");
  const contentId = ids();
  const assetId = ids();
  const storageRef = `assets/${userId}/${contentId}/${assetId}`;
  const bytes = randomBytes(4096);
  const file = join(s.dataDir, storageRef);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, bytes);
  const now = Date.now();
  s.composition.repository.withTransaction((scope) => {
    scope.contents.insert({ id: contentId, userId, source: { kind: "local" }, title: "上传的一讲", processingStatus: "succeeded", createdAt: now, updatedAt: now });
    scope.mediaAssets.insert({
      id: assetId, userId, contentId, kind: "managed_upload", storageRef, displayName: "第一讲.mp4", mimeType: "video/mp4",
      sizeBytes: bytes.length, fingerprint: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, availability: "available", retentionPolicy: "keep", createdAt: now,
    });
  });
  return { assetId, bytes };
}

async function settledServerJob(s: ComposedStack, jobId: string) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const job = backupExportJobDtoSchema.parse((await s.send({ method: "GET", url: `/api/backup/exports/${jobId}` }, s.adminCookie)).json());
    if (job.status !== "running") return job;
    if (Date.now() > deadline) throw new Error("export did not finish");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("backup routes on a server", () => {
  it("estimate, export, report progress and hand the archive to the browser once: HEAD, ranges, then the whole file", async () => {
    const s = await serverStack();
    const upload = seedServerUpload(s);
    const estimate = backupEstimateDtoSchema.parse(
      (await s.send({ method: "POST", url: "/api/backup/estimate", payload: { includeOriginals: true, includeCache: true } }, s.adminCookie)).json(),
    );
    expect(estimate.originals).toEqual({ count: 1, bytes: upload.bytes.length, unreadable: [] });

    const started = await s.send({ method: "POST", url: "/api/backup/exports", payload: { includeOriginals: true, includeCache: false, uiPreferences: { "amber.player.volume": "0.5" } } }, s.adminCookie);
    expect(started.statusCode).toBe(202);
    const { jobId } = backupExportAcceptedDtoSchema.parse(started.json());
    const job = await settledServerJob(s, jobId);
    expect(job.status).toBe("succeeded");
    const fileUrl = `/api/backup/exports/${jobId}/file`;
    expect(job.result?.downloadPath).toBe(fileUrl);
    const archivePath = join(s.dataDir, "tmp", "export", `${jobId}.amberbackup`);
    expect(statSync(archivePath).size).toBe(job.result?.sizeBytes);

    const head = await s.send({ method: "HEAD", url: fileUrl }, s.adminCookie);
    expect(head.statusCode).toBe(200);
    expect(head.headers["content-length"]).toBe(String(job.result?.sizeBytes));
    expect(head.headers["accept-ranges"]).toBe("bytes");
    expect(String(head.headers["content-disposition"])).toContain("attachment");
    expect(String(head.headers["content-disposition"])).toContain(job.result?.fileName ?? "missing");
    expect(head.headers["cache-control"]).toBe("no-store");

    const range = await s.send({ method: "GET", url: fileUrl, headers: { range: "bytes=0-99" } }, s.adminCookie);
    expect(range.statusCode).toBe(206);
    expect(range.headers["content-range"]).toBe(`bytes 0-99/${job.result?.sizeBytes}`);
    expect(range.rawPayload.length).toBe(100);
    expect(existsSync(archivePath)).toBe(true);

    const whole = await s.send({ method: "GET", url: fileUrl }, s.adminCookie);
    expect(whole.statusCode).toBe(200);
    expect(whole.rawPayload.length).toBe(job.result?.sizeBytes);
    expect(whole.rawPayload.subarray(0, 100).equals(range.rawPayload)).toBe(true);
    const copy = join(tempDataDir("amber-route-backup-"), "下载.amberbackup");
    writeFileSync(copy, whole.rawPayload);
    const entries = await readArchive(copy);
    const header = backupHeaderSchema.parse(JSON.parse(entries[0]?.bytes.toString("utf8") ?? ""));
    expect(header).toMatchObject({ mode: "server", includes: { originals: true, cache: false }, uiPreferences: { "amber.player.volume": "0.5" } });
    expect(header.originals.map((original) => [original.assetId, original.originalName])).toEqual([[upload.assetId, "第一讲.mp4"]]);
    expect(entries.find((entry) => entry.path === `originals/${upload.assetId}.mp4`)?.bytes.equals(upload.bytes)).toBe(true);

    // One whole download and the archive is gone, link and all.
    const deadline = Date.now() + 5000;
    while (existsSync(archivePath) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(existsSync(archivePath)).toBe(false);
    expect((await settledServerJob(s, jobId)).result?.downloadPath).toBeUndefined();
    expect((await s.send({ method: "GET", url: fileUrl }, s.adminCookie)).statusCode).toBe(404);
    expect((await s.send({ method: "HEAD", url: fileUrl }, s.adminCookie)).statusCode).toBe(404);
  });

  it("cancel a running export, refuse before the start-up sweep and with a destination grant, and answer only a signed-in administrator", async () => {
    const early = await serverStack({ background: false });
    const refused = await early.send({ method: "POST", url: "/api/backup/exports", payload: { includeOriginals: true, includeCache: false } }, early.adminCookie);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.code).toBe("conflict.starting_up");
    await early.composition.startBackground();

    const granted = await early.send(
      { method: "POST", url: "/api/backup/exports", payload: { grant: { path: "/tmp/x.amberbackup", purpose: "backup_output", expiresAt: Date.now() + 60_000, sig: "x" }, includeOriginals: true, includeCache: false } },
      early.adminCookie,
    );
    expect(granted.statusCode).toBe(400);
    expect((await early.send({ method: "POST", url: "/api/backup/estimate", payload: { includeOriginals: true, includeCache: false } })).statusCode).toBe(401);

    const started = await early.send({ method: "POST", url: "/api/backup/exports", payload: { includeOriginals: true, includeCache: false } }, early.adminCookie);
    const { jobId } = backupExportAcceptedDtoSchema.parse(started.json());
    const cancelled = backupExportJobDtoSchema.parse((await early.send({ method: "POST", url: `/api/backup/exports/${jobId}/cancel` }, early.adminCookie)).json());
    expect(["cancelled", "succeeded"]).toContain(cancelled.status);
    if (cancelled.status === "cancelled") {
      expect(cancelled.result).toBeUndefined();
      expect(existsSync(join(early.dataDir, "tmp", "export", `${jobId}.amberbackup`))).toBe(false);
    }
    expect((await early.send({ method: "GET", url: "/api/backup/exports/01UNKNOWN" }, early.adminCookie)).statusCode).toBe(404);
  });

  it("clear the temporary area when the server starts", async () => {
    const s = await serverStack({ background: false });
    const leftover = join(s.dataDir, "tmp", "export", "01OLD.amberbackup");
    mkdirSync(dirname(leftover), { recursive: true });
    writeFileSync(leftover, "left by a previous run");
    await s.composition.startBackground();
    expect(existsSync(join(s.dataDir, "tmp", "export"))).toBe(false);
  });

});
