import { createHash, randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HmacFileGrantVerifier } from "../../../src/server/adapters/file-grant/hmac-file-grant.ts";
import { MediaAssetService } from "../../../src/server/application/media-assets.ts";
import { isAmberError } from "../../../src/server/domain/errors.ts";
import type { MediaAsset } from "../../../src/server/domain/media-asset.ts";
import { CacheHoldRegistry } from "../../../src/server/pipeline/cache-holds.ts";
import { CachePathLocks } from "../../../src/server/pipeline/cache-path-locks.ts";
import { publishCache } from "../../../src/server/pipeline/cache-swap.ts";
import { BOB, createLocalContent, createTaskOfKind, LOCAL } from "../../fixtures/pipeline/harness.ts";
import { createMediaStack, type MediaStack } from "../../fixtures/pipeline/media-stack.ts";

const open: MediaStack[] = [];
afterEach(async () => {
  for (const stack of open.splice(0)) await stack.close();
});

async function codeOf(work: () => unknown): Promise<string | undefined> {
  try {
    await work();
  } catch (error) {
    if (isAmberError(error)) return error.appError.code;
    throw error;
  }
  return undefined;
}

describe("MediaAssetService and the trash", () => {
  it("treats the media of a trashed Content as unknown: playback, removal, save grants and the burn products", async () => {
    const s = createMediaStack();
    open.push(s);
    const service = new MediaAssetService({ repository: s.h.repository, media: s.stores, gate: s.h.gate, grants: new HmacFileGrantVerifier(randomBytes(32)) });
    const contentId = createLocalContent(s.h);
    const burnTask = createTaskOfKind(s.h, "burn", {}, { contentId });
    s.h.repository.withTransaction((scope) => scope.tasks.setProjection(LOCAL.userId, burnTask, "succeeded", 2));
    const asset = (id: string, extra: Partial<MediaAsset>): MediaAsset => ({
      id, userId: LOCAL.userId, contentId, kind: "managed_upload", storageRef: `assets/${LOCAL.userId}/${contentId}/${id}`, mimeType: "video/mp4",
      sizeBytes: 4, availability: "available", retentionPolicy: "keep", createdAt: 1, ...extra,
    });
    const upload = asset("01UPLOAD", {});
    const cache = asset("01CACHE", { kind: "platform_cache", storageRef: "media/第一讲.mp4", retentionPolicy: "evictable" });
    const burned = asset("01BURNED", { kind: "temporary", taskId: burnTask, retentionPolicy: "ephemeral" });
    s.h.repository.withTransaction((scope) => [upload, cache, burned].forEach((item) => scope.mediaAssets.insert(item)));
    await s.files.writeAtomic(upload.storageRef, Buffer.from("data"));
    await s.stores.cache.writeAtomic(cache.storageRef, Buffer.from("data"));
    expect(service.listBurnOutputs(LOCAL).map((output) => output.assetId)).toEqual([burned.id]);

    s.h.trash.trash(LOCAL, contentId);
    expect(await codeOf(() => service.playable(LOCAL, upload.id))).toBe("not_found");
    expect(await codeOf(() => service.delete(LOCAL, upload.id))).toBe("not_found");
    expect(await codeOf(() => service.delete(LOCAL, cache.id))).toBe("not_found");
    expect(await codeOf(() => service.saveGrant(LOCAL, cache.id))).toBe("not_found");
    expect(service.listBurnOutputs(LOCAL)).toEqual([]);
    expect(await s.files.stat(upload.storageRef)).toEqual({ sizeBytes: 4 });
    expect(await s.stores.cache.stat(cache.storageRef)).toEqual({ sizeBytes: 4 });
  });
});

const OLD = Buffer.from("the old cache file, version one");
const NEW = Buffer.from("the new cache file of the same quality, version two");
const TARGET = "media/课 [720P].mp4";
const digest = (bytes: Buffer) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

async function readAll(source: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of source) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

/**
 * A YouTube Content with an available 720P cache at `TARGET`, and a same-quality replacement
 * that can be published through the real swap protocol at any moment. `beforeLock` runs when
 * the service asks for the cache path's lock — after it read the row, before it opens the file.
 */
async function cacheWithReplacement() {
  const s = createMediaStack();
  open.push(s);
  const contentId = s.h.newId();
  s.h.repository.withTransaction((scope) =>
    scope.contents.insert({
      id: contentId, userId: LOCAL.userId, title: "课", processingStatus: "succeeded", createdAt: 1, updatedAt: 1,
      source: { kind: "youtube", sourceUrl: "https://www.youtube.com/watch?v=abcdefghijk", platformContentId: "abcdefghijk" },
    }),
  );
  const old: MediaAsset = {
    id: s.h.newId(), userId: LOCAL.userId, contentId, kind: "platform_cache", storageRef: TARGET, mimeType: "video/mp4", sizeBytes: OLD.length,
    quality: "720", qualityVerified: true, fingerprint: digest(OLD), availability: "available", retentionPolicy: "evictable", createdAt: 1,
  };
  s.h.repository.withTransaction((scope) => scope.mediaAssets.insert(old));
  await s.stores.cache.writeAtomic(TARGET, OLD);
  const locks = new CachePathLocks();
  const hooks = { beforeLock: async () => undefined as void };
  const service = new MediaAssetService({
    repository: s.h.repository,
    media: s.stores,
    gate: s.h.gate,
    locks: { withLock: async (ref, work) => (await hooks.beforeLock(), locks.withLock(ref, work)) },
  });
  const newId = s.h.newId();
  const replace = async () => {
    const scratch = await s.stores.cache.openScratch(newId);
    const downloadPath = join(scratch.path, "download.mp4");
    await writeFile(downloadPath, NEW);
    return publishCache(
      { repository: s.h.repository, cache: s.stores.cache, locks, holds: new CacheHoldRegistry() },
      { owner: LOCAL.userId, contentId, assetId: newId, downloadPath, targetRef: TARGET, type: "video", height: 720, mimeType: "video/mp4", identity: { sizeBytes: NEW.length, digest: digest(NEW) }, createdAt: 2 },
    );
  };
  return { s, service, old, newId, contentId, hooks, replace };
}

describe("MediaAssetService opens a file once and reads only that version", () => {
  it("keeps reading the old file whole when a same-quality replacement lands after it was opened", async () => {
    const { service, old, replace } = await cacheWithReplacement();
    for (const opened of [await service.playable(LOCAL, old.id), await service.downloadable(LOCAL, old.id)]) {
      expect(opened.sizeBytes).toBe(OLD.length);
      await opened.close();
    }
    const playing = await service.playable(LOCAL, old.id);
    const downloading = await service.downloadable(LOCAL, old.id);
    expect((await replace()).replaced).toEqual([old.id]);
    expect(await readAll(playing.read())).toEqual(OLD);
    expect(await readAll(downloading.read({ start: 4, end: 9 }))).toEqual(OLD.subarray(4, 10));
    await playing.close();
    await downloading.close();
  });

  it("answers not_found when the replacement lands between reading the row and opening the file, and serves the new cache whole", async () => {
    const { service, old, newId, hooks, replace } = await cacheWithReplacement();
    let replaced = false;
    hooks.beforeLock = async () => {
      if (!replaced) {
        replaced = true;
        await replace();
      }
    };
    expect(await codeOf(() => service.playable(LOCAL, old.id))).toBe("not_found");
    expect(replaced).toBe(true);
    expect(await codeOf(() => service.downloadable(LOCAL, old.id))).toBe("not_found");
    const fresh = await service.downloadable(LOCAL, newId);
    expect(fresh.sizeBytes).toBe(NEW.length);
    expect(await readAll(fresh.read())).toEqual(NEW);
  });

  it("answers not_found when the row's path changed, the row went missing, or the file is gone, before the file is opened", async () => {
    const { s, service, old, hooks } = await cacheWithReplacement();
    const update = (patch: Partial<MediaAsset>) =>
      s.h.repository.withTransaction((scope) => scope.mediaAssets.update(LOCAL.userId, { ...(scope.mediaAssets.get(LOCAL.userId, old.id) as MediaAsset), ...patch }));
    hooks.beforeLock = async () => update({ storageRef: "media/另一个.mp4" });
    expect(await codeOf(() => service.playable(LOCAL, old.id))).toBe("not_found");
    update({ storageRef: TARGET });
    hooks.beforeLock = async () => update({ availability: "missing" });
    expect(await codeOf(() => service.downloadable(LOCAL, old.id))).toBe("not_found");
    update({ availability: "available" });
    hooks.beforeLock = async () => s.stores.cache.remove(TARGET);
    expect(await codeOf(() => service.downloadable(LOCAL, old.id))).toBe("not_found");
    hooks.beforeLock = async () => undefined;
    expect(await codeOf(() => service.playable(LOCAL, old.id))).toBe("not_found");
  });

  it("offers only the owner's available platform caches outside the trash as downloads, under their cache file name", async () => {
    const { s, service, old, contentId } = await cacheWithReplacement();
    const opened = await service.downloadable(LOCAL, old.id);
    expect(opened).toMatchObject({ fileName: "课 [720P].mp4", mimeType: "video/mp4", sizeBytes: OLD.length });
    await opened.close();
    expect(await codeOf(() => service.downloadable(BOB, old.id))).toBe("not_found");
    expect(await codeOf(() => service.downloadable(LOCAL, "01UNKNOWN"))).toBe("not_found");
    const upload: MediaAsset = { ...old, id: s.h.newId(), kind: "managed_upload", storageRef: `assets/${LOCAL.userId}/${contentId}/upload`, retentionPolicy: "keep" };
    s.h.repository.withTransaction((scope) => scope.mediaAssets.insert(upload));
    await s.files.writeAtomic(upload.storageRef, OLD);
    expect(await codeOf(() => service.downloadable(LOCAL, upload.id))).toBe("not_found");
    // Playback still serves the upload.
    await (await service.playable(LOCAL, upload.id)).close();
    for (const availability of ["missing", "evicted"] as const) {
      s.h.repository.withTransaction((scope) => scope.mediaAssets.update(LOCAL.userId, { ...old, availability }));
      expect(await codeOf(() => service.downloadable(LOCAL, old.id)), availability).toBe("not_found");
    }
    s.h.repository.withTransaction((scope) => scope.mediaAssets.update(LOCAL.userId, old));
    s.h.trash.trash(LOCAL, contentId);
    expect(await codeOf(() => service.downloadable(LOCAL, old.id))).toBe("not_found");
  });
});
