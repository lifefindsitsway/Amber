import { afterEach, describe, expect, it, vi } from "vitest";
import { ImportContentService } from "../../../src/server/application/import-content.ts";
import { resolveSpeakerContext } from "../../../src/server/application/speaker-context.ts";
import { PlatformRegistry } from "../../../src/server/application/platforms.ts";
import { FairSemaphore } from "../../../src/server/pipeline/fair-semaphore.ts";
import { COLLECTION_PREVIEW_ITEMS_MAX, COLLECTION_PREVIEW_PAGE_SIZE, COLLECTION_PREVIEW_TTL_MS, IMPORT_BATCH_MAX, UI_LANGUAGE_DEFAULT } from "../../../src/shared/defaults.ts";
import { importRequestSchema } from "../../../src/shared/dto/import.ts";
import { platformTranscript } from "../../../src/server/domain/platform-subtitle.ts";
import { TRASH_RETENTION_MS } from "../../../src/server/domain/content.ts";
import { amberError, isAmberError } from "../../../src/server/domain/errors.ts";
import type { AppError } from "../../../src/shared/errors.ts";
import type { ModelRef, PromptRef } from "../../../src/server/domain/model-ref.ts";
import { customizablePrompt } from "../../../src/server/domain/prompts.ts";
import type { StageRun } from "../../../src/server/domain/task.ts";
import type { StageExecutionContext, StageExecutor, StageOutcome } from "../../../src/server/pipeline/executor.ts";
import { builtinPromptRefs, BOB, configureLlm, createHarness, LOCAL, stageRunsOf, taskOf, type Harness } from "../../fixtures/pipeline/harness.ts";
import { countRows } from "../../tools/sqlite.ts";

const BVID = "BV1xx411c7mD";
const LINK = `https://www.bilibili.com/video/${BVID}`;
const WATCH = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
const open: Harness[] = [];
function harness(): Harness {
  const created = createHarness();
  open.push(created);
  return created;
}
afterEach(async () => {
  for (const created of open.splice(0)) await created.close();
});

async function errorOf(work: () => Promise<unknown>): Promise<AppError | undefined> {
  try {
    await work();
  } catch (error) {
    if (isAmberError(error)) {
      return error.appError;
    }
    throw error;
  }
  return undefined;
}

async function codeOf(work: () => Promise<unknown>): Promise<string | undefined> {
  return (await errorOf(work))?.code;
}

const request = (settings: Record<string, unknown> = {}, url = LINK) => ({ items: [{ url }], settings: { autoProofread: true, ...settings } });

function contentOf(h: Harness, contentId: string | undefined, userId = LOCAL.userId) {
  return h.repository.withTransaction((scope) => scope.contents.get(userId, contentId as string));
}

/**
 * Gives the Content a primary read by speaker: two speakers in turn (the first with a
 * confirmed name), reviewed, as a user would leave it after checking the attributions.
 */
function giveReviewedPrimary(h: Harness, contentId: string): string {
  const speakers = [h.newId(), h.newId()];
  const { revision, segments } = platformTranscript({
    revisionId: h.newId(),
    contentId,
    language: "zh-CN",
    cues: [0, 1, 2, 3].map((index) => ({ startMs: index * 1000, endMs: index * 1000 + 900, text: `第${index + 1}句` })),
    acquisition: "guest",
    newId: h.newId,
    createdAt: 1,
  });
  const attributed = segments.map((segment, index) => ({ ...segment, speakerId: speakers[index % 2] as string }));
  h.repository.withTransaction((scope) => {
    scope.speakers.insert(LOCAL.userId, contentId, [{ id: speakers[0] as string, name: "蒋炎岩", nameConfirmedAt: 1 }, { id: speakers[1] as string }], 1);
    scope.transcripts.insertRevision(LOCAL.userId, revision, attributed);
    scope.contents.setPrimaryTranscript(LOCAL.userId, contentId, revision.id, 1);
    scope.speakerConfirmations.set(LOCAL.userId, contentId, revision.id, 2);
  });
  return revision.id;
}

/** Three parts on one bilibili submission. */
function threeParts(h: Harness, bvid = BVID): void {
  h.platforms.bilibili.video(bvid, {
    parts: [
      { platformPartId: "c1", title: "Lecture 1" },
      { platformPartId: "c2", title: "Lecture 2" },
      { platformPartId: "c3", title: "Lecture 3" },
    ],
  });
}

function bvid(n: number): string {
  return `BV1xx411c${String(n).padStart(3, "0")}`;
}

/** Gives the Content a platform transcript as its primary, as a finished subtitle stage would. */
function givePrimary(h: Harness, contentId: string): string {
  const { revision, segments } = platformTranscript({
    revisionId: h.newId(),
    contentId,
    language: "zh-CN",
    cues: [{ startMs: 0, endMs: 1000, text: "hello" }],
    acquisition: "guest",
    newId: h.newId,
    createdAt: 1,
  });
  h.repository.withTransaction((scope) => {
    scope.transcripts.insertRevision(LOCAL.userId, revision, segments);
    scope.contents.setPrimaryTranscript(LOCAL.userId, contentId, revision.id, 1);
  });
  return revision.id;
}

async function drain(h: Harness): Promise<void> {
  h.scheduler.start();
  await h.scheduler.whenIdle();
}

/**
 * A summary stage that records what the real one does: the base transcript (and the current
 * chapters, when there are any) as inputs, the model the stage ran with, the template and the
 * envelope prompt version it used, the speakers it read, and a result naming the revision.
 */
function summaryStage(h: Harness): StageExecutor & { calls: number } {
  const stage = {
    calls: 0,
    async run(context: StageExecutionContext): Promise<StageOutcome> {
      stage.calls += 1;
      const request = context.request as { kind: string; baseRevisionId?: string; templateRef: PromptRef };
      const owner = context.task.userId;
      const contentId = context.task.contentId as string;
      const envelope = context.prompt("summary.envelope").ref;
      const modelRef = context.modelRef as ModelRef;
      const revisionId = h.newId();
      const artifactId = h.newId();
      return {
        resultJson: { revisionId, mode: "single", reasons: [] },
        publish: (scope) => {
          const base = (request.kind === "regenerate_summary" ? request.baseRevisionId : scope.contents.get(owner, contentId)?.primaryTranscriptRevisionId) as string;
          const chapters = scope.chapters.getCurrent(owner, contentId);
          const speakerContext = resolveSpeakerContext(scope, owner, contentId, base, "transcript");
          const stored = scope.summaries.insertRevision(owner, {
            contentId,
            templateId: request.templateRef.id,
            artifactId,
            revision: {
              id: revisionId,
              provenance: {
                inputs: [{ kind: "transcriptRevision", id: base }, ...(chapters === undefined ? [] : [{ kind: "chapterRevision" as const, id: chapters.id }])],
                modelRef: { ...modelRef, providerNameSnapshot: "relay", modelDisplaySnapshot: modelRef.modelId },
                promptRef: request.templateRef,
                promptRefs: [request.templateRef, envelope],
                ...(speakerContext === undefined ? {} : { speakerContext }),
                createdAt: 1,
              },
              quality: "normal",
              body: "要点",
              citations: [],
              ...(chapters === undefined ? {} : { chapterRevisionId: chapters.id }),
            },
          });
          scope.summaries.setCurrent(owner, stored.artifactId, revisionId);
        },
      };
    },
  };
  return stage;
}

/**
 * Imports `LINK` with `settings` and runs it to the end with a primary in place (given by
 * `primary`, a platform transcript by default), so its summary stage writes a summary;
 * `before` sees the Content first. Later imports' Tasks run when `drain` is called again.
 */
async function summarized(
  h: Harness,
  settings: Record<string, unknown>,
  options: { primary?: (h: Harness, contentId: string) => string; before?: (contentId: string, taskId: string) => void } = {},
) {
  h.executors.summary = summaryStage(h);
  const first = await h.importContent.import(LOCAL, request(settings));
  const contentId = first.body.contentIds[0] as string;
  (options.primary ?? givePrimary)(h, contentId);
  options.before?.(contentId, first.body.taskIds[0] as string);
  await drain(h);
  return first;
}

const SRT = "1\n00:00:00,000 --> 00:00:02,000\nhello\n\n2\n00:00:02,000 --> 00:00:04,000\nworld\n";

describe("importing a link", () => {
  it("creates Content, ImportBatch and a queued process_content Task with its frozen request", async () => {
    const h = harness();
    const modelRef = configureLlm(h);
    const { status, body, replayed } = await h.importContent.import(LOCAL, request({ modelRef, outputLanguage: "zh-CN" }));
    expect({ status, replayed }).toEqual({ status: 202, replayed: false });
    const content = contentOf(h, body.contentIds[0]);
    expect(content).toMatchObject({
      source: { kind: "bilibili", sourceUrl: LINK, platformContentId: BVID, platformPartId: `${BVID}-cid` },
      importBatchId: body.importBatchId,
      processingStatus: "queued",
    });
    // A single-part submission carries no part title; the source stage fills the title.
    expect(content?.title).toBeUndefined();
    expect(JSON.parse(taskOf(h, body.taskIds[0] as string).requestJson)).toEqual({
      autoProofread: true,
      kind: "process_content",
      promptRefs: builtinPromptRefs("process_content"),
      diarization: { mode: "preferred" },
      modelRef,
      outputLanguage: "zh-CN",
      requestSchemaVersion: 1,
      templateRef: { id: "summary.core", version: 1 },
    });
    expect(h.repository.withTransaction((scope) => scope.importBatches.get(LOCAL.userId, body.importBatchId))).toMatchObject({
      sourceType: "links",
      totalItems: 1,
    });
  });

  it("freezes the user's default summary template when the settings name none", async () => {
    const h = harness();
    h.userSettings.patch(LOCAL, { defaultSummaryTemplateId: "summary.detailed" });
    const { body } = await h.importContent.import(LOCAL, request({}));
    expect(JSON.parse(taskOf(h, body.taskIds[0] as string).requestJson)).toMatchObject({ templateRef: { id: "summary.detailed", version: 2 } });
  });

  it("freezes only the requested ASR model, never the user's default, and refuses another user's or an unlisted one", async () => {
    const h = harness();
    const asrProfile = (userId: string, id: string) =>
      h.repository.withTransaction((scope) => scope.asrProfiles.insert({ id, userId, name: id, provider: "dashscope", models: [{ modelId: "fun-asr" }], createdAt: 1 }));
    asrProfile(LOCAL.userId, "mine");
    asrProfile(LOCAL.userId, "default");
    asrProfile(BOB.userId, "bobs");
    const frozen = async (settings: Record<string, unknown>, url: string) => {
      const { body } = await h.importContent.import(LOCAL, request(settings, url));
      return (JSON.parse(taskOf(h, body.taskIds[0] as string).requestJson) as { asrModelRef?: unknown }).asrModelRef;
    };
    expect(await frozen({}, `https://www.bilibili.com/video/${bvid(1)}`)).toBeUndefined();
    // The default only preselects a picker; a request that names no model stays without one.
    h.userSettings.patch(LOCAL, { defaultAsrModelRef: { asrProfileId: "default", modelId: "fun-asr" } });
    expect(await frozen({}, `https://www.bilibili.com/video/${bvid(2)}`)).toBeUndefined();
    expect(await frozen({ asrModelRef: { asrProfileId: "mine", modelId: "fun-asr" } }, `https://www.bilibili.com/video/${bvid(3)}`)).toEqual({ asrProfileId: "mine", modelId: "fun-asr" });
    for (const [index, asrModelRef] of [{ asrProfileId: "bobs", modelId: "fun-asr" }, { asrProfileId: "mine", modelId: "scribe_v2" }].entries()) {
      const refused = await errorOf(() => h.importContent.import(LOCAL, request({ asrModelRef }, `https://www.bilibili.com/video/${bvid(4 + index)}`)));
      expect(refused?.code).toBe("invalid_request");
      expect(refused?.userMessage).toContain("settings.asrModelRef");
    }
    expect(countRows(h.db, "task")).toBe(3);
  });

  describe("speaker identification", () => {
    const frozenDiarization = async (h: Harness, settings: Record<string, unknown>, n: number) => {
      const { body } = await h.importContent.import(LOCAL, request(settings, `https://www.bilibili.com/video/${bvid(n)}`));
      return (JSON.parse(taskOf(h, body.taskIds[0] as string).requestJson) as { diarization?: unknown }).diarization;
    };
    const asrProfile = (h: Harness, id: string, modelId: string, provider: "dashscope" | "elevenlabs" = "dashscope") =>
      h.repository.withTransaction((scope) => scope.asrProfiles.insert({ id, userId: LOCAL.userId, name: id, provider, models: [{ modelId }], createdAt: 1 }));

    it("freezes preferred or off by the user's setting at submission when the request gives none", async () => {
      const h = harness();
      expect(await frozenDiarization(h, {}, 10)).toEqual({ mode: "preferred" });
      h.userSettings.patch(LOCAL, { asrDiarization: false });
      expect(await frozenDiarization(h, {}, 11)).toEqual({ mode: "off" });
      h.userSettings.patch(LOCAL, { asrDiarization: true });
      expect(await frozenDiarization(h, {}, 12)).toEqual({ mode: "preferred" });
    });

    it("freezes the request's own mode and count as given, whatever the setting", async () => {
      const h = harness();
      h.userSettings.patch(LOCAL, { asrDiarization: false });
      expect(await frozenDiarization(h, { diarization: { mode: "required", speakerCount: 3 } }, 13)).toEqual({ mode: "required", speakerCount: 3 });
      expect(await frozenDiarization(h, { diarization: { mode: "preferred" } }, 14)).toEqual({ mode: "preferred" });
    });

    it("refuses a required request on a model that cannot identify speakers, and a count outside its range, before writing anything", async () => {
      const h = harness();
      asrProfile(h, "typed", "fun-asr-2026");
      asrProfile(h, "fun", "fun-asr");
      const asrModelRef = (asrProfileId: string, modelId: string) => ({ asrProfileId, modelId });
      const unsupported = await errorOf(() => h.importContent.import(LOCAL, request({ asrModelRef: asrModelRef("typed", "fun-asr-2026"), diarization: { mode: "required" } }, `https://www.bilibili.com/video/${bvid(15)}`)));
      expect(unsupported).toMatchObject({ code: "invalid_request.diarization_unavailable", details: { reason: "unsupported" } });
      const counted = await errorOf(() => h.importContent.import(LOCAL, request({ asrModelRef: asrModelRef("fun", "fun-asr"), diarization: { mode: "preferred", speakerCount: 101 } }, `https://www.bilibili.com/video/${bvid(16)}`)));
      expect(counted).toMatchObject({ code: "invalid_request.diarization_unavailable", details: { reason: "speaker_count" } });
      expect(countRows(h.db, "task")).toBe(0);
      expect(countRows(h.db, "content")).toBe(0);
      // A preferred request on the unsupported model goes through; so does an in-range count.
      expect(await frozenDiarization(h, { asrModelRef: asrModelRef("typed", "fun-asr-2026"), diarization: { mode: "preferred" } }, 17)).toEqual({ mode: "preferred" });
      expect(await frozenDiarization(h, { asrModelRef: asrModelRef("fun", "fun-asr"), diarization: { mode: "required", speakerCount: 100 } }, 18)).toEqual({ mode: "required", speakerCount: 100 });
    });

    it("does not check a required request when no model is chosen yet", async () => {
      const h = harness();
      expect(await frozenDiarization(h, { diarization: { mode: "required", speakerCount: 500 } }, 19)).toEqual({ mode: "required", speakerCount: 500 });
    });

    it("is not part of the intent: a re-import that differs only in it reuses the unfinished Task, which keeps its frozen request", async () => {
      const h = harness();
      const first = await h.importContent.import(LOCAL, request({ diarization: { mode: "off" } }));
      const again = await h.importContent.import(LOCAL, request({ diarization: { mode: "required", speakerCount: 2 } }));
      expect(again.body.taskIds).toEqual(first.body.taskIds);
      expect(countRows(h.db, "task")).toBe(1);
      expect(JSON.parse(taskOf(h, first.body.taskIds[0] as string).requestJson)).toMatchObject({ diarization: { mode: "off" } });
    });

    it("leaves a regenerate_summary request free of it", async () => {
      const h = harness();
      const modelRef = configureLlm(h);
      const first = await h.importContent.import(LOCAL, request({ modelRef, diarization: { mode: "required" } }));
      await drain(h);
      givePrimary(h, first.body.contentIds[0] as string);
      const other = configureLlm(h);
      const derived = await h.importContent.import(LOCAL, request({ modelRef: other }));
      const task = taskOf(h, derived.body.taskIds[0] as string);
      expect(task.kind).toBe("regenerate_summary");
      expect(JSON.parse(task.requestJson)).not.toHaveProperty("diarization");
    });
  });

  it("stores the canonical URL and needs no network for a single YouTube video", async () => {
    const h = harness();
    const { body } = await h.importContent.import(LOCAL, request({}, "https://youtu.be/dQw4w9WgXcQ?t=42"));
    expect(contentOf(h, body.contentIds[0])?.source).toEqual({ kind: "youtube", sourceUrl: WATCH, platformContentId: "dQw4w9WgXcQ" });
    expect(h.platforms.youtube.calls).toEqual([]);
  });

  it("refuses unsupported links, foreign models and a disk below the low-water mark", async () => {
    const h = harness();
    expect(await codeOf(() => h.importContent.import(LOCAL, request({}, "https://example.com/v/1")))).toBe("source_unsupported_url");
    const bobs = configureLlm(h, BOB.userId);
    expect(await codeOf(() => h.importContent.import(LOCAL, request({ modelRef: bobs })))).toBe("invalid_request");
    h.disk.low();
    expect(await codeOf(() => h.importContent.import(LOCAL, request()))).toBe("disk_low");
    expect(countRows(h.db, "content")).toBe(0);
    expect(countRows(h.db, "import_batch")).toBe(0);
  });

  it("expands a short link before recognizing it", async () => {
    const h = harness();
    h.platforms.bilibili.shortLinks.set("https://b23.tv/abc123", LINK);
    const { body } = await h.importContent.import(LOCAL, request({}, "https://b23.tv/abc123"));
    expect(contentOf(h, body.contentIds[0])?.source.platformContentId).toBe(BVID);
  });

  it("imports the same video once when a batch names it twice", async () => {
    const h = harness();
    const { body } = await h.importContent.import(LOCAL, { items: [{ url: LINK }, { url: `${LINK}?spm_id_from=x` }], settings: { autoProofread: true } });
    expect(body.contentIds).toHaveLength(1);
    expect(countRows(h.db, "content")).toBe(1);
  });

  it("passes the user's platform login to the online steps", async () => {
    const h = harness();
    await h.importContent.import(LOCAL, request());
    await h.platformAccounts.putCookies(LOCAL, "bilibili", "bili_session=<placeholder>");
    await h.importContent.import(LOCAL, request({ autoProofread: false }, `${LINK}?p=1`)).catch(() => undefined);
    expect(h.platforms.bilibili.callsOf("resolveParts").map((call) => call.withAuth)).toEqual([false, true]);
  });
});

describe("multi-part submissions", () => {
  it("requires an explicit choice and names the parts", async () => {
    const h = harness();
    threeParts(h);
    const error = await errorOf(() => h.importContent.import(LOCAL, request()));
    expect(error).toMatchObject({ code: "invalid_request.multipart_choice_required", details: { parts: ["c1", "c2", "c3"] } });
    expect(countRows(h.db, "content")).toBe(0);
  });

  it("imports one Content per chosen part into one ImportBatch, titled by the part", async () => {
    const h = harness();
    threeParts(h);
    const all = await h.importContent.import(LOCAL, { items: [{ url: LINK, parts: "all" }], settings: { autoProofread: true } });
    expect(all.body.contentIds).toHaveLength(3);
    expect(all.body.contentIds.map((id) => contentOf(h, id)?.source)).toEqual(
      [1, 2, 3].map((p) => ({ kind: "bilibili", sourceUrl: `${LINK}?p=${p}`, platformContentId: BVID, platformPartId: `c${p}` })),
    );
    expect(contentOf(h, all.body.contentIds[1])?.title).toBe("Lecture 2");
    expect(h.repository.withTransaction((scope) => scope.importBatches.get(LOCAL.userId, all.body.importBatchId))?.totalItems).toBe(3);
  });

  it("takes p=N, 'first' and a list of part ids, and rejects parts that do not exist", async () => {
    const h = harness();
    threeParts(h);
    const second = await h.importContent.import(LOCAL, request({}, `${LINK}?p=2`));
    expect(contentOf(h, second.body.contentIds[0])?.source.platformPartId).toBe("c2");
    const first = await h.importContent.import(LOCAL, { items: [{ url: LINK, parts: "first" }], settings: { autoProofread: true } });
    expect(contentOf(h, first.body.contentIds[0])?.source.platformPartId).toBe("c1");
    const listed = await h.importContent.import(LOCAL, { items: [{ url: LINK, parts: ["c3", "c2"] }], settings: { autoProofread: true } });
    expect(listed.body.contentIds.map((id) => contentOf(h, id)?.source.platformPartId)).toEqual(["c3", "c2"]);
    // p=2 and the listed c2 are the same Content.
    expect(listed.body.contentIds[1]).toBe(second.body.contentIds[0]);

    expect(await codeOf(() => h.importContent.import(LOCAL, request({}, `${LINK}?p=9`)))).toBe("invalid_request");
    expect(await codeOf(() => h.importContent.import(LOCAL, { items: [{ url: LINK, parts: ["c9"] }], settings: { autoProofread: true } }))).toBe(
      "invalid_request",
    );
  });

  it("rejects a part choice on a link that has no parts", async () => {
    const h = harness();
    expect(await codeOf(() => h.importContent.import(LOCAL, { items: [{ url: WATCH, parts: "all" }], settings: { autoProofread: true } }))).toBe(
      "invalid_request",
    );
  });
});

describe("collections", () => {
  const SPACE = "https://space.bilibili.com/1/lists/2?type=season";

  function scriptCollection(h: Harness, count: number): void {
    h.platforms.bilibili.collections.set("1_2", {
      title: "Course",
      items: Array.from({ length: count }, (_, i) => ({
        platformContentId: bvid(i),
        platformPartId: `${bvid(i)}-cid`,
        title: `Lecture ${i + 1}`,
        canonicalUrl: `https://www.bilibili.com/video/${bvid(i)}`,
      })),
    });
  }

  function itemsOf(h: Harness, collectionId: string) {
    return h.repository.withTransaction((scope) => scope.collections.listItems(LOCAL.userId, collectionId));
  }

  it("expands a platform collection into ordered Contents of one Collection named after it, and reuses it next time", async () => {
    const h = harness();
    scriptCollection(h, 3);
    const { body } = await h.importContent.import(LOCAL, request({}, SPACE));
    expect(body.contentIds).toHaveLength(3);
    expect(h.repository.withTransaction((scope) => scope.importBatches.get(LOCAL.userId, body.importBatchId))).toMatchObject({
      sourceType: "platform_collection",
      totalItems: 3,
    });
    const collection = h.repository.withTransaction((scope) => scope.collections.findByPlatformCollectionId(LOCAL.userId, "1_2"));
    expect(collection).toMatchObject({ name: "Course", platformCollectionId: "1_2" });
    expect(itemsOf(h, collection?.id as string).map((item) => [item.contentId, item.position])).toEqual(body.contentIds.map((id, i) => [id, i]));
    expect(contentOf(h, body.contentIds[0])).toMatchObject({ title: "Lecture 1", source: { platformCollectionId: "1_2" } });

    scriptCollection(h, 4);
    const again = await h.importContent.import(LOCAL, request({}, SPACE));
    expect(again.body.contentIds.slice(0, 3)).toEqual(body.contentIds);
    expect(countRows(h.db, "collection")).toBe(1);
    expect(itemsOf(h, collection?.id as string)).toHaveLength(4);
  });

  it("files loose links into a new named Collection or an existing one", async () => {
    const h = harness();
    const named = await h.importContent.import(LOCAL, { items: [{ url: LINK }, { url: WATCH }], settings: { autoProofread: true }, collection: { name: "Mine" } });
    const collection = h.repository.withTransaction((scope) => scope.collections.list(LOCAL.userId)).find((c) => c.name === "Mine");
    expect(itemsOf(h, collection?.id as string).map((item) => item.contentId)).toEqual(named.body.contentIds);

    await h.importContent.import(LOCAL, { items: [{ url: `https://www.bilibili.com/video/${bvid(7)}` }], settings: { autoProofread: true }, collection: { id: collection?.id as string } });
    expect(itemsOf(h, collection?.id as string)).toHaveLength(3);
  });

  it("answers not_found for a Collection that is not the user's, writing nothing", async () => {
    const h = harness();
    expect(await codeOf(() => h.importContent.import(LOCAL, { ...request(), collection: { id: "nope" } }))).toBe("not_found");
    expect(countRows(h.db, "content")).toBe(0);
    expect(countRows(h.db, "import_batch")).toBe(0);
  });

  it("refuses parts or initial subtitles on a collection link", async () => {
    const h = harness();
    scriptCollection(h, 2);
    expect(await codeOf(() => h.importContent.import(LOCAL, { items: [{ url: SPACE, parts: "all" }], settings: { autoProofread: true } }))).toBe(
      "invalid_request",
    );
  });
});

describe("whole-batch checks", () => {
  it("rejects more than IMPORT_BATCH_MAX items before going online", async () => {
    const h = harness();
    const items = Array.from({ length: IMPORT_BATCH_MAX + 1 }, (_, i) => ({ url: `https://www.bilibili.com/video/${bvid(i)}` }));
    const error = await errorOf(() => h.importContent.import(LOCAL, { items, settings: { autoProofread: true } }));
    expect(error).toMatchObject({ code: "invalid_request.batch_too_large", details: { itemCount: IMPORT_BATCH_MAX + 1, limit: IMPORT_BATCH_MAX } });
    expect(h.platforms.bilibili.calls).toEqual([]);
  });

  it("counts expanded collection entries against the limit", async () => {
    const h = harness();
    h.platforms.bilibili.collections.set("1_2", {
      title: "Huge",
      items: Array.from({ length: IMPORT_BATCH_MAX + 1 }, (_, i) => ({ platformContentId: bvid(i), canonicalUrl: `https://www.bilibili.com/video/${bvid(i)}` })),
    });
    const error = await errorOf(() => h.importContent.import(LOCAL, request({}, "https://space.bilibili.com/1/lists/2")));
    expect(error).toMatchObject({ code: "invalid_request.batch_too_large", details: { itemCount: IMPORT_BATCH_MAX + 1 } });
    expect(countRows(h.db, "content")).toBe(0);
  });

  it("writes nothing when any item fails online", async () => {
    const h = harness();
    h.platforms.bilibili.resolveParts = async (ref) => {
      if (ref.platformContentId === bvid(2)) {
        throw amberError("source_unreachable", "scripted");
      }
      return [{ platformPartId: "c", index: 1, title: "", durationMs: 1000, canonicalUrl: `https://www.bilibili.com/video/${ref.platformContentId}` }];
    };
    const items = [1, 2, 3].map((i) => ({ url: `https://www.bilibili.com/video/${bvid(i)}` }));
    expect(await codeOf(() => h.importContent.import(LOCAL, { items, settings: { autoProofread: true } }))).toBe("source_unreachable");
    expect(countRows(h.db, "content")).toBe(0);
    expect(countRows(h.db, "import_batch")).toBe(0);
    expect(countRows(h.db, "task")).toBe(0);
  });
});

describe("initial subtitles", () => {
  it("imports the subtitle as the new Content's primary and records it on the Task", async () => {
    const h = harness();
    const { body } = await h.importContent.import(LOCAL, {
      items: [{ url: WATCH, initialSubtitle: { text: SRT, language: "en-us" } }],
      settings: { autoProofread: true },
    });
    const content = contentOf(h, body.contentIds[0]);
    const revisions = h.repository.withTransaction((scope) => scope.transcripts.listRevisions(LOCAL.userId, content?.id as string));
    expect(revisions).toHaveLength(1);
    expect(revisions[0]).toMatchObject({ kind: "imported", language: "en-US", segmentCount: 2 });
    expect(content?.primaryTranscriptRevisionId).toBe(revisions[0]?.id);
    expect(JSON.parse(taskOf(h, body.taskIds[0] as string).requestJson)).toMatchObject({ initialSubtitleRevisionId: revisions[0]?.id });
  });

  it("refuses an initial subtitle for an existing Content, a mismatched format and a bad language", async () => {
    const h = harness();
    await h.importContent.import(LOCAL, request({}, WATCH));
    const withSubtitle = (subtitle: Record<string, unknown>) => ({ items: [{ url: WATCH, initialSubtitle: subtitle }], settings: { autoProofread: true } });
    expect(await codeOf(() => h.importContent.import(LOCAL, withSubtitle({ text: SRT, language: "en" }) as never))).toBe("conflict");
    const fresh = "https://www.youtube.com/watch?v=aaaaaaaaaaa";
    const other = (subtitle: Record<string, unknown>) => ({ items: [{ url: fresh, initialSubtitle: subtitle }], settings: { autoProofread: true } });
    expect(await codeOf(() => h.importContent.import(LOCAL, other({ text: SRT, format: "vtt", language: "en" }) as never))).toBe(
      "invalid_request.subtitle_format",
    );
    expect(await codeOf(() => h.importContent.import(LOCAL, other({ text: SRT, language: "not a tag" }) as never))).toBe("invalid_request");
    expect(countRows(h.db, "transcript_revision")).toBe(0);
  });

  it("refuses an initial subtitle on a multi-part choice", async () => {
    const h = harness();
    threeParts(h);
    const body = { items: [{ url: LINK, parts: "all" as const, initialSubtitle: { text: SRT, language: "zh" } }], settings: { autoProofread: true } };
    expect(await codeOf(() => h.importContent.import(LOCAL, body))).toBe("invalid_request");
  });
});

describe("inspecting a link", () => {
  it("describes single, multi-part and collection links without writing anything", async () => {
    const h = harness();
    expect(await h.importContent.inspect(LOCAL, { url: WATCH })).toEqual({ kind: "single", canonicalUrl: WATCH });
    threeParts(h);
    expect(await h.importContent.inspect(LOCAL, { url: LINK })).toEqual({
      kind: "multipart",
      canonicalUrl: LINK,
      parts: [1, 2, 3].map((index) => ({ platformPartId: `c${index}`, index, title: `Lecture ${index}`, durationMs: 600_000 })),
    });
    expect(await h.importContent.inspect(LOCAL, { url: `${LINK}?p=3` })).toEqual({ kind: "single", canonicalUrl: `${LINK}?p=3`, title: "Lecture 3" });
    h.platforms.youtube.collections.set("PLabcdefghij", { title: "Playlist", items: [{ platformContentId: "dQw4w9WgXcQ", canonicalUrl: WATCH }] });
    expect(await h.importContent.inspect(LOCAL, { url: "https://www.youtube.com/playlist?list=PLabcdefghij" })).toEqual({
      kind: "collection",
      canonicalUrl: "https://www.youtube.com/playlist?list=PLabcdefghij",
      title: "Playlist",
      itemCount: 1,
      items: [{ platformContentId: "dQw4w9WgXcQ", canonicalUrl: WATCH, index: 0, state: "new" }],
      previewId: expect.any(String),
      totalCount: 1,
      offset: 0,
    });
    expect(countRows(h.db, "content")).toBe(0);
  });

  it("records a login the platform turns away as expired, and only a login", async () => {
    const h = harness();
    h.platforms.bilibili.resolveParts = async () => Promise.reject(amberError("auth_required", "scripted"));
    await expect(h.importContent.inspect(LOCAL, { url: LINK })).rejects.toThrow();
    expect(h.repository.withTransaction((scope) => scope.platformAccounts.get(LOCAL.userId, "bilibili"))).toBeUndefined();
    h.platformAccounts.putCookies(LOCAL, "bilibili", "bili_session=<placeholder>");
    await expect(h.importContent.inspect(LOCAL, { url: LINK })).rejects.toThrow();
    expect(h.repository.withTransaction((scope) => scope.platformAccounts.get(LOCAL.userId, "bilibili"))?.status).toBe("expired");
  });
});

describe("heavy-job governor", () => {
  const PLAYLIST = "https://www.youtube.com/playlist?list=PLabcdefghij";

  /** The harness's import service again, with `heavy` recording each slot's group and the platform calls made inside it. */
  function governed(h: Harness, governor: FairSemaphore) {
    const slots: Array<{ group: string; calls: string[] }> = [];
    const allCalls = () => [...h.platforms.bilibili.calls, ...h.platforms.youtube.calls];
    const service = new ImportContentService({
      repository: h.repository,
      bus: h.bus,
      control: { kick: () => undefined },
      platforms: new PlatformRegistry([h.platforms.bilibili, h.platforms.youtube]),
      credentials: h.platformAccounts,
      disk: h.disk,
      settings: h.settings,
      newId: h.newId,
      heavy: {
        run: (ref, signal, work) =>
          governor.run(ref, signal, async () => {
            const before = new Set(allCalls());
            try {
              return await work();
            } finally {
              slots.push({ group: ref.key, calls: allCalls().filter((call) => !before.has(call)).map((call) => call.method) });
            }
          }),
      },
    });
    return { service, slots };
  }

  it("resolves parts only once it holds a slot in the user's foreground group", async () => {
    const h = harness();
    threeParts(h);
    const governor = new FairSemaphore(() => 1);
    const { service, slots } = governed(h, governor);
    const release = await governor.acquire({ key: "task:other", createdAt: 0 }, new AbortController().signal);
    const imported = service.import(LOCAL, { items: [{ url: LINK, parts: "all" }], settings: { autoProofread: true } });
    await vi.waitFor(() => expect(governor.groupCount).toBe(2));
    // The only slot is taken: nothing has gone online for the parts yet.
    expect(h.platforms.bilibili.callsOf("resolveParts")).toEqual([]);
    release();
    expect((await imported).body.contentIds).toHaveLength(3);
    expect(slots).toEqual([{ group: `foreground:${LOCAL.userId}`, calls: ["resolveParts"] }]);
    expect(governor.inFlight).toBe(0);
  });

  it("runs every collection listing and part resolution in the user's foreground group, whatever the platform", async () => {
    const h = harness();
    threeParts(h);
    h.platforms.youtube.collections.set("PLabcdefghij", { title: "Playlist", items: [{ platformContentId: "dQw4w9WgXcQ", canonicalUrl: WATCH }] });
    h.platforms.bilibili.collections.set("1_2", { title: "Course", items: [{ platformContentId: bvid(1), canonicalUrl: `https://www.bilibili.com/video/${bvid(1)}` }] });
    const { service, slots } = governed(h, new FairSemaphore(() => 1));

    await service.import(LOCAL, { items: [{ url: LINK, parts: "first" }, { url: PLAYLIST }, { url: "https://space.bilibili.com/1/lists/2?type=season" }], settings: { autoProofread: true } });
    await service.inspect(BOB, { url: LINK });
    await service.inspect(BOB, { url: PLAYLIST });

    const local = `foreground:${LOCAL.userId}`;
    const bob = `foreground:${BOB.userId}`;
    expect(slots).toEqual([
      { group: local, calls: ["resolveParts"] },
      { group: local, calls: ["listCollection"] },
      { group: local, calls: ["resolveCollectionEntries"] },
      { group: local, calls: ["listCollection"] },
      { group: local, calls: ["resolveCollectionEntries"] },
      { group: bob, calls: ["resolveParts"] },
      { group: bob, calls: ["listCollection"] },
      { group: bob, calls: ["resolveCollectionEntries"] },
    ]);
  });
});

describe("re-importing the same link", () => {
  it("reuses an unfinished Task with the same intent and records a new ImportBatch", async () => {
    const h = harness();
    const first = await h.importContent.import(LOCAL, request());
    const again = await h.importContent.import(LOCAL, request());
    expect(again.body.taskIds).toEqual(first.body.taskIds);
    expect(again.body.contentIds).toEqual(first.body.contentIds);
    expect(again.body.importBatchId).not.toBe(first.body.importBatchId);
    expect(contentOf(h, first.body.contentIds[0])?.importBatchId).toBe(first.body.importBatchId);
    expect(countRows(h.db, "task")).toBe(1);
  });

  it("refuses a different intent while an unfinished Task holds the lane", async () => {
    const h = harness();
    await h.importContent.import(LOCAL, request());
    expect(await codeOf(() => h.importContent.import(LOCAL, request({ autoProofread: false })))).toBe("conflict.mutation_lane");
  });

  it("reuses a succeeded Task with the same intent and starts over after a failure", async () => {
    const h = harness();
    const modelRef = configureLlm(h);
    const first = await h.importContent.import(LOCAL, request({ modelRef }));
    await drain(h);
    expect(taskOf(h, first.body.taskIds[0] as string).statusProjection).toBe("succeeded");
    const same = await h.importContent.import(LOCAL, request({ modelRef }));
    expect(same.body.taskIds).toEqual(first.body.taskIds);

    // Without a primary there is nothing to summarize from: a different intent is a new pass.
    const different = await h.importContent.import(LOCAL, request({ modelRef, outputLanguage: "en" }));
    expect(taskOf(h, different.body.taskIds[0] as string).kind).toBe("process_content");
    await h.scheduler.whenIdle();

    h.executors.source = { run: async () => Promise.reject(amberError("paid_content")) };
    const failing = await h.importContent.import(LOCAL, request({ modelRef, outputLanguage: "ja" }));
    await h.scheduler.whenIdle();
    expect(taskOf(h, failing.body.taskIds[0] as string).statusProjection).toBe("failed");
    const retried = await h.importContent.import(LOCAL, request({ modelRef, outputLanguage: "ja" }));
    expect(retried.body.taskIds).not.toEqual(failing.body.taskIds);
    expect(taskOf(h, retried.body.taskIds[0] as string).kind).toBe("process_content");
  });

  it("turns a change of model or output language alone into a regenerate_summary on the current primary", async () => {
    const h = harness();
    const modelRef = configureLlm(h);
    const otherModel = configureLlm(h);
    const first = await h.importContent.import(LOCAL, request({ modelRef }));
    await drain(h);
    // Nothing runs from here on, so derived Tasks stay unfinished.
    await h.scheduler.stop();
    const contentId = first.body.contentIds[0] as string;
    const primary = givePrimary(h, contentId);

    const changed = await h.importContent.import(LOCAL, request({ modelRef: otherModel, outputLanguage: "en" }));
    const summary = taskOf(h, changed.body.taskIds[0] as string);
    expect(summary.kind).toBe("regenerate_summary");
    expect(JSON.parse(summary.requestJson)).toEqual({
      requestSchemaVersion: 1,
      kind: "regenerate_summary",
      promptRefs: builtinPromptRefs("regenerate_summary"),
      modelRef: otherModel,
      outputLanguage: "en",
      templateRef: { id: "summary.core", version: 1 },
      baseRevisionId: primary,
    });
    // Submitted again while it is unfinished: the same summary Task; a different summary intent conflicts.
    const again = await h.importContent.import(LOCAL, request({ modelRef: otherModel, outputLanguage: "en" }));
    expect(again.body.taskIds).toEqual(changed.body.taskIds);
    expect(await codeOf(() => h.importContent.import(LOCAL, request({ modelRef: otherModel, outputLanguage: "ja" })))).toBe("conflict.mutation_lane");
  });

  it("freezes the speakers of a reviewed primary into the regenerate_summary of a summary-only change, as a direct submission does", async () => {
    const h = harness();
    const modelRef = configureLlm(h);
    const otherModel = configureLlm(h);
    const first = await h.importContent.import(LOCAL, request({ modelRef }));
    await drain(h);
    await h.scheduler.stop();
    const contentId = first.body.contentIds[0] as string;
    const primary = giveReviewedPrimary(h, contentId);
    const expected = h.repository.withTransaction((scope) => resolveSpeakerContext(scope, LOCAL.userId, contentId, primary, "transcript"));
    expect(expected?.speakers.map((speaker) => speaker.label)).toEqual(["蒋炎岩", "发言人 2"]);

    const changed = await h.importContent.import(LOCAL, request({ modelRef: otherModel, outputLanguage: "en" }));
    const summary = taskOf(h, changed.body.taskIds[0] as string);
    expect(summary.kind).toBe("regenerate_summary");
    expect(JSON.parse(summary.requestJson)).toEqual({
      requestSchemaVersion: 1,
      kind: "regenerate_summary",
      promptRefs: builtinPromptRefs("regenerate_summary"),
      modelRef: otherModel,
      outputLanguage: "en",
      templateRef: { id: "summary.core", version: 1 },
      baseRevisionId: primary,
      speakerContext: expected,
    });
    // Submitted again while it is unfinished: the same summary Task, its snapshot included.
    const again = await h.importContent.import(LOCAL, request({ modelRef: otherModel, outputLanguage: "en" }));
    expect(again.body.taskIds).toEqual(changed.body.taskIds);
  });

  it("freezes the chosen template version and turns a template change alone into a regenerate_summary", async () => {
    const h = harness();
    const modelRef = configureLlm(h);
    const first = await h.importContent.import(LOCAL, request({ modelRef }));
    await drain(h);
    await h.scheduler.stop();
    const contentId = first.body.contentIds[0] as string;
    const primary = givePrimary(h, contentId);
    const custom = h.summaryTemplates.create(LOCAL, { name: "Mine", prompt: "## 只要要点" });
    h.summaryTemplates.patch(LOCAL, custom.id, { prompt: "## 只要要点（第二版）" });

    const changed = await h.importContent.import(LOCAL, request({ modelRef, templateId: custom.id }));
    const summary = taskOf(h, changed.body.taskIds[0] as string);
    expect(summary.kind).toBe("regenerate_summary");
    expect(JSON.parse(summary.requestJson)).toMatchObject({ templateRef: { id: custom.id, version: 2 }, baseRevisionId: primary });
  });

  it("refuses a template that is unknown, deleted or another user's", async () => {
    const h = harness();
    const deleted = h.summaryTemplates.create(LOCAL, { name: "Gone", prompt: "x" });
    h.summaryTemplates.delete(LOCAL, deleted.id);
    const bobs = h.summaryTemplates.create(BOB, { name: "Bob's", prompt: "x" });
    for (const templateId of ["nope", deleted.id, bobs.id]) {
      const error = await errorOf(() => h.importContent.import(LOCAL, request({ templateId })));
      expect(error?.code).toBe("invalid_request");
      expect(error?.userMessage).toContain("settings.templateId");
    }
    expect(h.repository.withTransaction((scope) => scope.contents.list(LOCAL.userId))).toEqual([]);
  });

  it("ignores autoProofread once a primary exists", async () => {
    const h = harness();
    const modelRef = configureLlm(h);
    const first = await summarized(h, { modelRef });
    expect(taskOf(h, first.body.taskIds[0] as string).statusProjection).toBe("succeeded");
    const toggled = await h.importContent.import(LOCAL, request({ modelRef, autoProofread: false }));
    expect(toggled.body.taskIds).toEqual(first.body.taskIds);
    expect(countRows(h.db, "task")).toBe(1);
  });

  it("ignores the ASR model once a primary exists", async () => {
    const h = harness();
    const modelRef = configureLlm(h);
    h.repository.withTransaction((scope) => scope.asrProfiles.insert({ id: "other", userId: LOCAL.userId, name: "other", provider: "dashscope", models: [{ modelId: "fun-asr" }], createdAt: 1 }));
    const first = await summarized(h, { modelRef });
    expect(taskOf(h, first.body.taskIds[0] as string).statusProjection).toBe("succeeded");
    const switched = await h.importContent.import(LOCAL, request({ modelRef, asrModelRef: { asrProfileId: "other", modelId: "fun-asr" } }));
    expect(switched.body.taskIds).toEqual(first.body.taskIds);
    expect(countRows(h.db, "task")).toBe(1);
  });

  it("keeps Content per user: the same link imported by another user is a separate Content", async () => {
    const h = harness();
    const mine = await h.importContent.import(LOCAL, request());
    const bobs = await h.importContent.import(BOB, request());
    expect(bobs.body.contentIds).not.toEqual(mine.body.contentIds);
  });
});

describe("re-importing when a summary still stands", () => {
  function tasksOf(h: Harness): string[] {
    return (h.db.prepare("SELECT id FROM task ORDER BY id").all() as Array<{ id: string }>).map((row) => row.id);
  }
  function summaryOf(h: Harness, contentId: string, templateId = "summary.core") {
    const artifact = h.repository.withTransaction((scope) => scope.summaries.findArtifact(LOCAL.userId, contentId, templateId));
    return artifact as { id: string; currentRevisionId: string };
  }
  async function reimport(h: Harness, settings: Record<string, unknown>) {
    const answer = await h.importContent.import(LOCAL, request(settings));
    return taskOf(h, answer.body.taskIds[0] as string);
  }
  function primaryOf(h: Harness, contentId: string): string {
    return contentOf(h, contentId)?.primaryTranscriptRevisionId as string;
  }

  it("answers with the Task that wrote it when nothing changed, and summarizes again once the summary is gone", async () => {
    const h = harness();
    const modelRef = configureLlm(h);
    const first = await summarized(h, { modelRef });
    const contentId = first.body.contentIds[0] as string;
    expect(summaryOf(h, contentId).currentRevisionId).toBeDefined();

    const same = await h.importContent.import(LOCAL, request({ modelRef }));
    expect(same.body.taskIds).toEqual(first.body.taskIds);
    expect(countRows(h.db, "task")).toBe(1);

    h.db.prepare("DELETE FROM summary_artifact WHERE content_id = ?").run(contentId);
    const again = await reimport(h, { modelRef });
    expect(again.kind).toBe("regenerate_summary");
    expect(JSON.parse(again.requestJson)).toMatchObject({ baseRevisionId: primaryOf(h, contentId), modelRef, templateRef: { id: "summary.core", version: 1 } });
    expect(countRows(h.db, "task")).toBe(2);
  });

  it("answers B, C, B with the Task of each template's summary, creating only the second summary", async () => {
    const h = harness();
    const modelRef = configureLlm(h);
    const c = h.summaryTemplates.create(LOCAL, { name: "C", prompt: "## 只要要点" });
    const first = await summarized(h, { modelRef });
    const toC = await reimport(h, { modelRef, templateId: c.id });
    expect(toC.kind).toBe("regenerate_summary");
    await drain(h);
    expect(taskOf(h, toC.id).statusProjection).toBe("succeeded");

    const backToB = await h.importContent.import(LOCAL, request({ modelRef }));
    expect(backToB.body.taskIds).toEqual(first.body.taskIds);
    const backToC = await h.importContent.import(LOCAL, request({ modelRef, templateId: c.id }));
    expect(backToC.body.taskIds).toEqual([toC.id]);
    expect(tasksOf(h)).toEqual([first.body.taskIds[0], toC.id]);
  });

  it("judges the output language by the current revision: B in Chinese, English, Chinese summarizes again; an absent language is the default", async () => {
    const h = harness();
    const modelRef = configureLlm(h);
    await summarized(h, { modelRef, outputLanguage: "zh-CN" });
    const english = await reimport(h, { modelRef, outputLanguage: "en" });
    expect(english.kind).toBe("regenerate_summary");
    await drain(h);
    const chinese = await reimport(h, { modelRef, outputLanguage: "zh-CN" });
    expect(chinese.kind).toBe("regenerate_summary");
    expect(JSON.parse(chinese.requestJson)).toMatchObject({ outputLanguage: "zh-CN" });
    expect(countRows(h.db, "task")).toBe(3);

    const other = harness();
    const otherModel = configureLlm(other);
    const absent = await summarized(other, { modelRef: otherModel });
    const explicit = await other.importContent.import(LOCAL, request({ modelRef: otherModel, outputLanguage: UI_LANGUAGE_DEFAULT }));
    expect(explicit.body.taskIds).toEqual(absent.body.taskIds);
    expect(countRows(other.db, "task")).toBe(1);
  });

  it("judges a summary restored to an earlier revision by how that revision was made", async () => {
    const h = harness();
    const modelRef = configureLlm(h);
    const first = await summarized(h, { modelRef, outputLanguage: "zh-CN" });
    const contentId = first.body.contentIds[0] as string;
    const chineseRevision = summaryOf(h, contentId).currentRevisionId;
    await reimport(h, { modelRef, outputLanguage: "en" });
    await drain(h);
    expect(summaryOf(h, contentId).currentRevisionId).not.toBe(chineseRevision);

    h.summaries.setCurrent(LOCAL, summaryOf(h, contentId).id, chineseRevision);
    const chinese = await h.importContent.import(LOCAL, request({ modelRef, outputLanguage: "zh-CN" }));
    expect(chinese.body.taskIds).toEqual(first.body.taskIds);
    expect(countRows(h.db, "task")).toBe(2);
    const english = await reimport(h, { modelRef, outputLanguage: "en" });
    expect(english.kind).toBe("regenerate_summary");
    expect(countRows(h.db, "task")).toBe(3);
  });

  describe("freshness, by the summary freshness rules", () => {
    it("still stands after the transcript is only corrected: the new primary descends from the summarized one", async () => {
      const h = harness();
      const modelRef = configureLlm(h);
      const first = await summarized(h, { modelRef });
      const contentId = first.body.contentIds[0] as string;
      const parent = primaryOf(h, contentId);
      const { revision, segments } = platformTranscript({
        revisionId: h.newId(),
        contentId,
        language: "zh-CN",
        cues: [{ startMs: 0, endMs: 1000, text: "hello!" }],
        acquisition: "guest",
        newId: h.newId,
        createdAt: 2,
      });
      h.repository.withTransaction((scope) => {
        scope.transcripts.insertRevision(LOCAL.userId, { ...revision, kind: "manual", generation: { kind: "manual" }, parentRevisionId: parent }, segments);
        scope.contents.setPrimaryTranscript(LOCAL.userId, contentId, revision.id, 2);
      });
      const same = await h.importContent.import(LOCAL, request({ modelRef }));
      expect(same.body.taskIds).toEqual(first.body.taskIds);
      expect(countRows(h.db, "task")).toBe(1);
    });

    it("no longer stands after a new transcription becomes the primary", async () => {
      const h = harness();
      const modelRef = configureLlm(h);
      const first = await summarized(h, { modelRef });
      const contentId = first.body.contentIds[0] as string;
      const transcribed = givePrimary(h, contentId);
      const again = await reimport(h, { modelRef });
      expect(again.kind).toBe("regenerate_summary");
      expect(JSON.parse(again.requestJson)).toMatchObject({ baseRevisionId: transcribed });
    });

    it("no longer stands once the chapters it was summarized by changed", async () => {
      const h = harness();
      const modelRef = configureLlm(h);
      const chapters = (contentId: string, title: string) =>
        h.repository.withTransaction((scope) => {
          const stored = scope.chapters.insertPlatformRevision(LOCAL.userId, contentId, {
            id: h.newId(),
            artifactId: h.newId(),
            chapters: [{ startMs: 0, endMs: 1000, title }],
            createdAt: 1,
          });
          scope.chapters.setCurrent(LOCAL.userId, contentId, stored.revisionId);
          return stored.revisionId;
        });
      const first = await summarized(h, { modelRef }, { before: (contentId) => chapters(contentId, "开头") });
      const contentId = first.body.contentIds[0] as string;
      const same = await h.importContent.import(LOCAL, request({ modelRef }));
      expect(same.body.taskIds).toEqual(first.body.taskIds);

      chapters(contentId, "新的开头");
      const again = await reimport(h, { modelRef });
      expect(again.kind).toBe("regenerate_summary");
    });
  });

  it("does not trust a summary whose Task later failed, nor one no succeeded summary stage names", async () => {
    const h = harness();
    const modelRef = configureLlm(h);
    const c = h.summaryTemplates.create(LOCAL, { name: "C", prompt: "## 只要要点" });
    const first = await summarized(h, { modelRef });
    const toC = await reimport(h, { modelRef, templateId: c.id });
    await drain(h);
    h.repository.withTransaction((scope) => scope.tasks.setProjection(LOCAL.userId, toC.id, "failed", Date.now()));
    const againC = await reimport(h, { modelRef, templateId: c.id });
    expect(againC.kind).toBe("regenerate_summary");
    expect(againC.id).not.toBe(toC.id);
    await drain(h);

    const firstTask = first.body.taskIds[0] as string;
    const run = stageRunsOf(h, firstTask).find((candidate) => candidate.stage === "summary" && candidate.status === "succeeded");
    expect(run).toBeDefined();
    h.repository.withTransaction((scope) => scope.stageRuns.update(LOCAL.userId, { ...(run as StageRun), resultJson: JSON.stringify({ revisionId: h.newId(), mode: "single", reasons: [] }) }));
    const againB = await reimport(h, { modelRef });
    expect(againB.kind).toBe("regenerate_summary");
    expect(againB.id).not.toBe(firstTask);
  });

  it("compares models by reference: a changed service address is the same model, another model or a stage's own model is not", async () => {
    const h = harness();
    const modelRef = configureLlm(h);
    const otherModel = configureLlm(h);
    const first = await summarized(h, { modelRef });
    h.db.prepare("UPDATE provider_profile SET base_url = ? WHERE id = ?").run("https://relay.invalid/v2", modelRef.providerProfileId);
    const moved = await h.importContent.import(LOCAL, request({ modelRef }));
    expect(moved.body.taskIds).toEqual(first.body.taskIds);
    const another = await reimport(h, { modelRef: otherModel });
    expect(another.kind).toBe("regenerate_summary");

    // The summary stage ran with a model of its own: the revision records that one.
    const staged = harness();
    const asked = configureLlm(staged);
    const stageModel = configureLlm(staged);
    const overridden = await summarized(staged, { modelRef: asked }, {
      before: (_contentId, taskId) => {
        const run = stageRunsOf(staged, taskId).find((candidate) => candidate.stage === "summary") as StageRun;
        staged.repository.withTransaction((scope) => scope.stageRuns.update(LOCAL.userId, { ...run, inputJson: JSON.stringify({ modelRef: stageModel }) }));
      },
    });
    const stageModelAsked = await staged.importContent.import(LOCAL, request({ modelRef: stageModel }));
    expect(stageModelAsked.body.taskIds).toEqual(overridden.body.taskIds);
    const sameRequest = await reimport(staged, { modelRef: asked });
    expect(sameRequest.kind).toBe("regenerate_summary");
  });

  it("leaves speakers out of the comparison", async () => {
    const h = harness();
    const modelRef = configureLlm(h);
    const first = await summarized(h, { modelRef }, { primary: giveReviewedPrimary });
    const contentId = first.body.contentIds[0] as string;
    const revision = h.repository.withTransaction((scope) => scope.summaries.getRevision(LOCAL.userId, summaryOf(h, contentId).currentRevisionId));
    expect(revision?.provenance.speakerContext?.speakers.map((speaker) => speaker.label)).toEqual(["蒋炎岩", "发言人 2"]);
    const named = h.repository.withTransaction((scope) => scope.speakers.list(LOCAL.userId, contentId))[1] as { id: string };
    h.repository.withTransaction((scope) => scope.speakers.update(LOCAL.userId, contentId, named.id, { name: "王二", nameConfirmedAt: 3 }, 3));
    const same = await h.importContent.import(LOCAL, request({ modelRef }));
    expect(same.body.taskIds).toEqual(first.body.taskIds);
    expect(countRows(h.db, "task")).toBe(1);
  });

  it("compares the summary prompt versions the revision was made with", async () => {
    const h = harness();
    const modelRef = configureLlm(h);
    await summarized(h, { modelRef });
    const builtin = customizablePrompt("summary.envelope")?.builtin.text as string;
    h.prompts.update(LOCAL, "summary.envelope", { text: `${builtin}\n只用短句。` });
    const again = await reimport(h, { modelRef });
    expect(again.kind).toBe("regenerate_summary");
  });
});

describe("Idempotency-Key", () => {
  it("replays the stored response for the same key and body without going online, even while new work is paused", async () => {
    const h = harness();
    const first = await h.importContent.import(LOCAL, request(), "key-1");
    const calls = h.platforms.bilibili.calls.length;
    h.disk.low();
    const second = await h.importContent.import(LOCAL, request(), "key-1");
    expect(second).toEqual({ ...first, replayed: true });
    expect(h.platforms.bilibili.calls).toHaveLength(calls);
    expect(countRows(h.db, "import_batch")).toBe(1);
    expect(countRows(h.db, "idempotency_record")).toBe(1);
  });

  it("answers idempotency_conflict for the same key with a different body", async () => {
    const h = harness();
    await h.importContent.import(LOCAL, request(), "key-1");
    expect(await codeOf(() => h.importContent.import(LOCAL, request({ autoProofread: false }), "key-1"))).toBe("idempotency_conflict");
  });

  it("scopes keys per user", async () => {
    const h = harness();
    const mine = await h.importContent.import(LOCAL, request(), "shared-key");
    const bobs = await h.importContent.import(BOB, request(), "shared-key");
    expect(bobs.replayed).toBe(false);
    expect(bobs.body.taskIds).not.toEqual(mine.body.taskIds);
  });
});

describe("importing what is in the trash", () => {
  const SPACE = "https://space.bilibili.com/1/lists/2?type=season";
  const T0 = 1_790_000_000_000;
  afterEach(() => {
    vi.useRealTimers();
  });

  function scriptCollection(h: Harness, count: number): void {
    h.platforms.bilibili.collections.set("1_2", {
      title: "Course",
      items: Array.from({ length: count }, (_, i) => ({
        platformContentId: bvid(i),
        platformPartId: `${bvid(i)}-cid`,
        title: `Lecture ${i + 1}`,
        canonicalUrl: `https://www.bilibili.com/video/${bvid(i)}`,
      })),
    });
  }

  /** Imports and finishes, so the Contents can go to the trash. */
  async function imported(h: Harness, body: ReturnType<typeof request>) {
    const result = await h.importContent.import(LOCAL, body);
    await drain(h);
    await h.scheduler.stop();
    return result.body;
  }

  const trashedIds = (h: Harness) => h.trash.list(LOCAL, { limit: 50 }).items.map((item) => item.id);

  it("restores a Content a new direct import names, in the same transaction, and reuses it", async () => {
    const h = harness();
    const modelRef = configureLlm(h);
    const first = await imported(h, request({ modelRef }));
    const contentId = first.contentIds[0] as string;
    h.trash.trash(LOCAL, contentId);
    const again = await h.importContent.import(LOCAL, request({ modelRef }));
    expect(again.body).toMatchObject({ contentIds: [contentId], skippedTrashedContentIds: [] });
    // The same intent already succeeded: nothing new runs.
    expect(again.body.taskIds).toEqual(first.taskIds);
    expect(contentOf(h, contentId)?.id).toBe(contentId);
    expect(trashedIds(h)).toEqual([]);
  });

  it("skips Contents an expanded collection names, reporting them, and imports the rest", async () => {
    const h = harness();
    const modelRef = configureLlm(h);
    scriptCollection(h, 2);
    const first = await imported(h, request({ modelRef }, SPACE));
    const [kept, trashed] = first.contentIds as [string, string];
    h.trash.trash(LOCAL, trashed);
    scriptCollection(h, 3);
    const again = await h.importContent.import(LOCAL, request({ modelRef }, SPACE));
    expect(again.body.skippedTrashedContentIds).toEqual([trashed]);
    expect(again.body.contentIds).toHaveLength(2);
    expect(again.body.contentIds[0]).toBe(kept);
    expect(h.repository.withTransaction((scope) => scope.importBatches.get(LOCAL.userId, again.body.importBatchId))?.totalItems).toBe(2);
    expect(trashedIds(h)).toEqual([trashed]);
  });

  it("answers 202 with empty lists when every expanded item is in the trash, creating no platform collection", async () => {
    const h = harness();
    const modelRef = configureLlm(h);
    scriptCollection(h, 2);
    const first = await imported(h, request({ modelRef }, SPACE));
    for (const id of first.contentIds) h.trash.trash(LOCAL, id);
    h.repository.withTransaction((scope) => scope.collections.delete(LOCAL.userId, (scope.collections.findByPlatformCollectionId(LOCAL.userId, "1_2") as { id: string }).id));
    const again = await h.importContent.import(LOCAL, { ...request({ modelRef }, SPACE), collection: { name: "Renamed course" } });
    expect(again.status).toBe(202);
    expect(again.body).toMatchObject({ taskIds: [], contentIds: [], skippedTrashedContentIds: [...first.contentIds].sort() });
    expect(h.repository.withTransaction((scope) => scope.collections.findByPlatformCollectionId(LOCAL.userId, "1_2"))).toBeUndefined();
    // A named target is still created, like for a collection that lists nothing.
    expect(h.collections.list(LOCAL).items.map((collection) => [collection.name, collection.itemCount])).toEqual([["Renamed course", 0]]);
    expect(h.repository.withTransaction((scope) => scope.importBatches.get(LOCAL.userId, again.body.importBatchId))?.totalItems).toBe(0);
  });

  it("restores an item named directly even when a collection in the same request lists it too", async () => {
    const h = harness();
    const modelRef = configureLlm(h);
    scriptCollection(h, 1);
    const first = await imported(h, request({ modelRef }, SPACE));
    const contentId = first.contentIds[0] as string;
    h.trash.trash(LOCAL, contentId);
    const again = await h.importContent.import(LOCAL, {
      items: [{ url: SPACE }, { url: `https://www.bilibili.com/video/${bvid(0)}` }],
      settings: { autoProofread: true, modelRef },
    });
    expect(again.body).toMatchObject({ contentIds: [contentId], skippedTrashedContentIds: [] });
    expect(trashedIds(h)).toEqual([]);
  });

  it("does not restore through an idempotent replay, nor once the retention has run out", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    const h = harness();
    const modelRef = configureLlm(h);
    h.platforms.bilibili.video(BVID, { parts: [{ platformPartId: "c1", title: "Lecture 1" }] });
    const first = await h.importContent.import(LOCAL, request({ modelRef }), "key-1");
    await drain(h);
    await h.scheduler.stop();
    const contentId = first.body.contentIds[0] as string;
    h.trash.trash(LOCAL, contentId);
    const replay = await h.importContent.import(LOCAL, request({ modelRef }), "key-1");
    expect(replay).toEqual({ ...first, replayed: true });
    expect(trashedIds(h)).toEqual([contentId]);

    vi.setSystemTime(T0 + TRASH_RETENTION_MS);
    const expired = await h.importContent.import(LOCAL, request({ modelRef }));
    expect(expired.body).toMatchObject({ taskIds: [], contentIds: [], skippedTrashedContentIds: [contentId] });
    expect(trashedIds(h)).toEqual([contentId]);
  });
});

describe("collection previews and chosen entries", () => {
  const SPACE = "https://space.bilibili.com/1/lists/2";
  const OTHER_SPACE = "https://space.bilibili.com/1/lists/3";
  const T0 = 1_800_000_000_000;
  const video = (n: number) => `https://www.bilibili.com/video/${bvid(n)}`;

  /** Scripts bilibili collection `1_<sid>` with the given video numbers in platform order. */
  function script(h: Harness, numbers: readonly number[], options: { sid?: number; unavailable?: readonly number[]; totalCount?: number } = {}): void {
    h.platforms.bilibili.collections.set(`1_${options.sid ?? 2}`, {
      title: `Course ${options.sid ?? 2}`,
      items: numbers.map((n) => ({
        platformContentId: bvid(n),
        platformPartId: `${bvid(n)}-cid`,
        title: `Lecture ${n}`,
        durationMs: 60_000,
        canonicalUrl: video(n),
        ...(options.unavailable?.includes(n) === true ? { unavailable: "private" as const } : {}),
      })),
      ...(options.totalCount === undefined ? {} : { totalCount: options.totalCount }),
    });
  }

  const range = (count: number, from = 0) => Array.from({ length: count }, (_, i) => from + i);

  /** The harness's import service again, on a clock the test moves. */
  function clocked(h: Harness) {
    const clock = { now: T0 };
    const service = new ImportContentService({
      repository: h.repository,
      bus: h.bus,
      control: { kick: () => undefined },
      platforms: new PlatformRegistry([h.platforms.bilibili, h.platforms.youtube]),
      credentials: h.platformAccounts,
      disk: h.disk,
      settings: h.settings,
      newId: h.newId,
      now: () => clock.now,
    });
    return { service, clock };
  }

  const chosen = (url: string, numbers: readonly number[], previewId?: string) => ({
    url,
    entries: numbers.map(bvid),
    ...(previewId === undefined ? {} : { previewId }),
  });
  const importOf = (items: Array<{ url: string; entries?: string[]; previewId?: string }>, extra: Record<string, unknown> = {}) => ({
    items,
    settings: { autoProofread: true },
    ...extra,
  });

  function platformCollection(h: Harness, sid = 2) {
    return h.repository.withTransaction((scope) => scope.collections.findByPlatformCollectionId(LOCAL.userId, `1_${sid}`));
  }

  /** The members' video numbers in position order. */
  function orderOf(h: Harness, collectionId: string): number[] {
    return h.repository.withTransaction((scope) =>
      scope.collections
        .listItems(LOCAL.userId, collectionId)
        .map((item) => Number((scope.contents.getIncludingTrashed(LOCAL.userId, item.contentId)?.source.platformContentId ?? "").slice(-3))),
    );
  }

  const videoOf = (h: Harness, contentId: string | undefined) => Number(contentOf(h, contentId)?.source.platformContentId?.slice(-3));
  const listings = (h: Harness) => h.platforms.bilibili.callsOf("listCollection").length;

  describe("importing chosen entries", () => {
    it("imports only the chosen entries, creating their Tasks in the chosen order, and places them in the platform's order", async () => {
      const h = harness();
      script(h, range(6));
      const { status, body } = await h.importContent.import(LOCAL, importOf([chosen(SPACE, [4, 1, 3])]));
      expect(status).toBe(202);
      expect(body.contentIds.map((id) => videoOf(h, id))).toEqual([4, 1, 3]);
      // One creation time and ascending ids: the scheduler admits them in this order.
      expect([...body.taskIds].sort()).toEqual(body.taskIds);
      const createdAt = new Set(body.taskIds.map((id) => taskOf(h, id).createdAt));
      expect(createdAt.size).toBe(1);
      const collection = platformCollection(h);
      expect(orderOf(h, collection?.id as string)).toEqual([1, 3, 4]);
      expect(body.collectionIds).toEqual([collection?.id]);
      // Only the chosen entries were resolved.
      expect(h.platforms.bilibili.resolvedEntries).toEqual([[bvid(4), bvid(1), bvid(3)]]);
      expect(contentOf(h, body.contentIds[0])).toMatchObject({ title: "Lecture 4", durationMs: 60_000, source: { platformCollectionId: "1_2" } });
    });

    it("refuses entries that are not in the collection, entries on a single video, a preview id without entries and repeated entries", async () => {
      const h = harness();
      script(h, range(3));
      const notListed = await errorOf(() => h.importContent.import(LOCAL, importOf([chosen(SPACE, [1, 9])])));
      expect(notListed).toMatchObject({ code: "invalid_request" });
      expect(notListed?.userMessage).toContain("items[0].entries");
      expect(await codeOf(() => h.importContent.import(LOCAL, importOf([{ url: video(1), entries: [bvid(1)] }])))).toBe("invalid_request");
      expect(await codeOf(() => h.importContent.import(LOCAL, importOf([{ url: SPACE, previewId: "p" }])))).toBe("invalid_request");
      expect(importRequestSchema.safeParse(importOf([chosen(SPACE, [1, 1])])).success).toBe(false);
      expect(importRequestSchema.safeParse(importOf([{ url: SPACE, entries: [] }])).success).toBe(false);
      expect(countRows(h.db, "content")).toBe(0);
      expect(countRows(h.db, "import_batch")).toBe(0);
    });

    it("refuses a chosen entry the platform marks unavailable, and fails a whole-collection import on one found unavailable only when resolved", async () => {
      const h = harness();
      script(h, range(3), { unavailable: [1] });
      const listed = await errorOf(() => h.importContent.import(LOCAL, importOf([chosen(SPACE, [0, 1])])));
      expect(listed).toMatchObject({ code: "invalid_request" });
      expect(listed?.userMessage).toContain("items[0].entries");
      // Refused from the listing alone, before resolving anything.
      expect(h.platforms.bilibili.callsOf("resolveCollectionEntries")).toEqual([]);

      // The listing knows nothing; the part list of entry 2 says the submission is gone.
      script(h, range(3));
      const fake = h.platforms.bilibili;
      const resolve = fake.resolveCollectionEntries.bind(fake);
      fake.resolveCollectionEntries = async (...args) =>
        (await resolve(...args)).map((item) =>
          item.platformContentId === bvid(2) ? { platformContentId: item.platformContentId, canonicalUrl: item.canonicalUrl, unavailable: "removed" as const } : item,
        );
      const resolved = await errorOf(() => h.importContent.import(LOCAL, importOf([chosen(SPACE, [0, 2])])));
      expect(resolved).toMatchObject({ code: "invalid_request" });
      expect(resolved?.userMessage).toContain("items[0].entries");
      expect(await codeOf(() => h.importContent.import(LOCAL, importOf([{ url: SPACE }])))).toBe("source_unreachable");
      const preview = await h.importContent.inspect(LOCAL, { url: SPACE });
      expect(preview.items?.[2]).toMatchObject({ state: "unavailable", unavailableReason: "removed" });
      expect(await codeOf(() => h.importContent.import(LOCAL, importOf([chosen(SPACE, [2], preview.previewId)])))).toBe("invalid_request");
      expect(countRows(h.db, "content")).toBe(0);
      expect(countRows(h.db, "import_batch")).toBe(0);
    });

    it("orders several collections by the order of their links, then by each one's chosen order", async () => {
      const h = harness();
      script(h, range(4));
      script(h, range(3, 10), { sid: 3 });
      const { body } = await h.importContent.import(LOCAL, importOf([chosen(OTHER_SPACE, [12, 10]), chosen(SPACE, [3, 0])]));
      expect(body.contentIds.map((id) => videoOf(h, id))).toEqual([12, 10, 3, 0]);
      expect([...body.taskIds].sort()).toEqual(body.taskIds);
      expect(body.collectionIds).toEqual([platformCollection(h, 3)?.id, platformCollection(h, 2)?.id]);
    });

    it("refuses a collection over IMPORT_BATCH_MAX without a choice before resolving any entry, and too many chosen entries before going online", async () => {
      const h = harness();
      script(h, range(IMPORT_BATCH_MAX + 1));
      const whole = await errorOf(() => h.importContent.import(LOCAL, importOf([{ url: SPACE }])));
      expect(whole).toMatchObject({ code: "invalid_request.batch_too_large", details: { itemCount: IMPORT_BATCH_MAX + 1 } });
      expect(h.platforms.bilibili.callsOf("resolveCollectionEntries")).toEqual([]);
      const tooMany = await errorOf(() => h.importContent.import(LOCAL, importOf([chosen(SPACE, range(IMPORT_BATCH_MAX + 1))])));
      expect(tooMany).toMatchObject({ code: "invalid_request.batch_too_large", details: { itemCount: IMPORT_BATCH_MAX + 1 } });
      expect(listings(h)).toBe(1);
      const { body } = await h.importContent.import(LOCAL, importOf([chosen(SPACE, [IMPORT_BATCH_MAX, 0])]));
      expect(body.contentIds).toHaveLength(2);
    });
  });

  describe("one video in several collections", () => {
    it("is one Content with one Task in every collection that lists it, its own collection field left as first imported", async () => {
      const h = harness();
      script(h, [0, 1, 2]);
      script(h, [2, 3], { sid: 3 });
      const { body } = await h.importContent.import(LOCAL, importOf([chosen(SPACE, [2, 0]), chosen(OTHER_SPACE, [3, 2]), { url: video(2) }]));
      expect(body.contentIds.map((id) => videoOf(h, id))).toEqual([2, 0, 3]);
      expect(body.taskIds).toHaveLength(3);
      expect(countRows(h.db, "content")).toBe(3);
      expect(countRows(h.db, "task")).toBe(3);
      const [first, second] = [platformCollection(h, 2), platformCollection(h, 3)];
      expect(orderOf(h, first?.id as string)).toEqual([0, 2]);
      expect(orderOf(h, second?.id as string)).toEqual([2, 3]);
      expect(contentOf(h, body.contentIds[0])?.source).toEqual({
        kind: "bilibili",
        sourceUrl: video(2),
        platformContentId: bvid(2),
        platformPartId: `${bvid(2)}-cid`,
        platformCollectionId: "1_2",
      });
      expect(body.collectionIds).toEqual([first?.id, second?.id]);
    });

    it("joins the collection when the video was named on its own first, without the collection field", async () => {
      const h = harness();
      script(h, [0, 1]);
      const { body } = await h.importContent.import(LOCAL, importOf([{ url: video(1) }, { url: SPACE }]));
      expect(body.contentIds.map((id) => videoOf(h, id))).toEqual([1, 0]);
      expect(orderOf(h, platformCollection(h)?.id as string)).toEqual([0, 1]);
      expect(contentOf(h, body.contentIds[0])?.source.platformCollectionId).toBeUndefined();
      // Named first as a link, as before: the batch is a batch of links.
      expect(h.repository.withTransaction((scope) => scope.importBatches.get(LOCAL.userId, body.importBatchId))?.sourceType).toBe("links");
    });
  });

  describe("member positions", () => {
    it("puts later members back in the platform's order and keeps a hand-made order", async () => {
      const h = harness();
      script(h, range(5));
      await h.importContent.import(LOCAL, importOf([chosen(SPACE, [0, 2, 4])]));
      const collectionId = platformCollection(h)?.id as string;
      await h.importContent.import(LOCAL, importOf([chosen(SPACE, [1])]));
      expect(orderOf(h, collectionId)).toEqual([0, 1, 2, 4]);
      // The user moves 4 to the front; the members already there keep that order.
      h.repository.withTransaction((scope) => {
        const items = scope.collections.listItems(LOCAL.userId, collectionId);
        scope.collections.reorder(LOCAL.userId, collectionId, [items[3], items[0], items[1], items[2]].map((item) => item?.id as string));
      });
      await h.importContent.import(LOCAL, importOf([chosen(SPACE, [3])]));
      expect(orderOf(h, collectionId)).toEqual([4, 0, 1, 2, 3]);
    });

    it("rewrites nothing and leaves the collection's time alone when no member is new", async () => {
      const h = harness();
      script(h, range(3));
      const { service, clock } = clocked(h);
      await service.import(LOCAL, importOf([chosen(SPACE, [0, 2])]));
      const collectionId = platformCollection(h)?.id as string;
      const before = h.repository.withTransaction((scope) => ({ items: scope.collections.listItems(LOCAL.userId, collectionId), collection: scope.collections.get(LOCAL.userId, collectionId) }));
      clock.now += 60_000;
      await service.import(LOCAL, importOf([chosen(SPACE, [2, 0])]));
      await service.import(LOCAL, importOf([{ url: video(0) }]));
      const after = h.repository.withTransaction((scope) => ({ items: scope.collections.listItems(LOCAL.userId, collectionId), collection: scope.collections.get(LOCAL.userId, collectionId) }));
      expect(after).toEqual(before);
      expect(after.collection?.updatedAt).toBe(T0);
    });

    it("keeps members the platform no longer lists, and places new ones after the nearest listed member", async () => {
      const h = harness();
      script(h, [0, 1, 2]);
      await h.importContent.import(LOCAL, request({}, SPACE));
      script(h, [1, 5, 2, 3]);
      await h.importContent.import(LOCAL, request({}, SPACE));
      expect(orderOf(h, platformCollection(h)?.id as string)).toEqual([0, 1, 5, 2, 3]);
    });

    it("keeps trashed members in their slots", async () => {
      const h = harness();
      const modelRef = configureLlm(h);
      script(h, [0, 1, 2]);
      const { body } = await h.importContent.import(LOCAL, importOf([chosen(SPACE, [0, 2])], { settings: { autoProofread: true, modelRef } }));
      await drain(h);
      await h.scheduler.stop();
      h.trash.trash(LOCAL, body.contentIds[0] as string);
      await h.importContent.import(LOCAL, importOf([chosen(SPACE, [1])]));
      expect(orderOf(h, platformCollection(h)?.id as string)).toEqual([0, 1, 2]);
    });

    it("merges once in the platform's order when the chosen collection is the platform collection, appending the rest", async () => {
      const h = harness();
      script(h, range(4));
      await h.importContent.import(LOCAL, importOf([chosen(SPACE, [0, 3])]));
      const collectionId = platformCollection(h)?.id as string;
      const { body } = await h.importContent.import(LOCAL, importOf([chosen(SPACE, [2, 1]), { url: video(9) }], { collection: { id: collectionId } }));
      expect(orderOf(h, collectionId)).toEqual([0, 1, 2, 3, 9]);
      expect(body.collectionIds).toEqual([collectionId]);
    });

    it("appends to another chosen collection in the batch's order, after the platform collections in the answer", async () => {
      const h = harness();
      script(h, range(4));
      const { body } = await h.importContent.import(LOCAL, importOf([chosen(SPACE, [3, 1])], { collection: { name: "Mine" } }));
      const mine = h.collections.list(LOCAL).items.find((collection) => collection.name === "Mine")?.id as string;
      expect(orderOf(h, mine)).toEqual([3, 1]);
      expect(body.collectionIds).toEqual([platformCollection(h)?.id, mine]);
    });
  });

  describe("re-importing chosen entries", () => {
    it("reuses or creates Tasks as before for finished, unfinished and trashed Contents", async () => {
      const h = harness();
      const modelRef = configureLlm(h);
      script(h, range(4));
      const first = await h.importContent.import(LOCAL, importOf([chosen(SPACE, [0, 1])], { settings: { autoProofread: true, modelRef } }));
      await drain(h);
      await h.scheduler.stop();
      h.trash.trash(LOCAL, first.body.contentIds[1] as string);
      const running = await h.importContent.import(LOCAL, importOf([chosen(SPACE, [2])], { settings: { autoProofread: true, modelRef } }));
      const again = await h.importContent.import(LOCAL, importOf([chosen(SPACE, [2, 1, 0, 3])], { settings: { autoProofread: true, modelRef } }));
      expect(again.body.skippedTrashedContentIds).toEqual([first.body.contentIds[1]]);
      expect(again.body.contentIds.map((id) => videoOf(h, id))).toEqual([2, 0, 3]);
      // The unfinished Task and the succeeded one with the same intent are reused; only 3 is new.
      expect(again.body.taskIds.slice(0, 2)).toEqual([running.body.taskIds[0], first.body.taskIds[0]]);
      expect(countRows(h.db, "task")).toBe(4);
    });
  });

  describe("confirmCollections", () => {
    it("refuses collection links without entries, a short link's included, before listing anything", async () => {
      const h = harness();
      script(h, range(2));
      h.platforms.bilibili.shortLinks.set("https://b23.tv/abc", SPACE);
      const error = await errorOf(() =>
        h.importContent.import(LOCAL, importOf([{ url: video(7) }, { url: "https://b23.tv/abc" }, { url: SPACE }, chosen(SPACE, [1])], { confirmCollections: true })),
      );
      expect(error).toMatchObject({ code: "invalid_request.collection_choice_required", details: { urls: ["https://b23.tv/abc", SPACE] } });
      expect(listings(h)).toBe(0);
      expect(h.platforms.bilibili.callsOf("resolveParts")).toEqual([]);
      const { body } = await h.importContent.import(LOCAL, importOf([chosen("https://b23.tv/abc", [1]), { url: video(7) }], { confirmCollections: true }));
      expect(body.contentIds.map((id) => videoOf(h, id))).toEqual([1, 7]);
    });

    it("leaves a request without the new fields as it was", async () => {
      const h = harness();
      script(h, range(3));
      const { body } = await h.importContent.import(LOCAL, request({}, SPACE));
      expect(body.contentIds.map((id) => videoOf(h, id))).toEqual([0, 1, 2]);
      expect(Object.keys(body).sort()).toEqual(["collectionIds", "contentIds", "importBatchId", "skippedTrashedContentIds", "taskIds"]);
      expect(h.platforms.bilibili.resolvedEntries).toEqual([[bvid(0), bvid(1), bvid(2)]]);
    });
  });

  describe("previews", () => {
    it("lists once and resolves one page at a time, later pages from the cached listing", async () => {
      const h = harness();
      script(h, range(120));
      const first = await h.importContent.inspect(LOCAL, { url: SPACE });
      expect(first).toMatchObject({ kind: "collection", title: "Course 2", itemCount: 120, totalCount: 120, offset: 0, nextOffset: COLLECTION_PREVIEW_PAGE_SIZE });
      expect(first.truncated).toBeUndefined();
      expect(first.items?.map((item) => item.index)).toEqual(range(COLLECTION_PREVIEW_PAGE_SIZE));
      expect(first.items?.[0]).toEqual({
        platformContentId: bvid(0),
        platformPartId: `${bvid(0)}-cid`,
        title: "Lecture 0",
        durationMs: 60_000,
        canonicalUrl: video(0),
        index: 0,
        state: "new",
      });
      const second = await h.importContent.inspect(LOCAL, { url: SPACE, previewId: first.previewId as string, offset: 50 });
      expect(second).toMatchObject({ previewId: first.previewId, offset: 50, nextOffset: 100 });
      const last = await h.importContent.inspect(LOCAL, { url: SPACE, previewId: first.previewId as string, offset: 100 });
      expect(last.items).toHaveLength(20);
      expect(last.nextOffset).toBeUndefined();
      expect(listings(h)).toBe(1);
      expect(h.platforms.bilibili.resolvedEntries).toEqual([range(50).map(bvid), range(50, 50).map(bvid), range(20, 100).map(bvid)]);
      // Asking for a page again resolves nothing.
      await h.importContent.inspect(LOCAL, { url: SPACE, previewId: first.previewId as string, offset: 50 });
      expect(h.platforms.bilibili.resolvedEntries).toHaveLength(3);
      expect(await codeOf(() => h.importContent.inspect(LOCAL, { url: SPACE, previewId: first.previewId as string, offset: 120 }))).toBe("invalid_request");
    });

    it("imports from a live preview without listing again, resolving only chosen entries it had not resolved", async () => {
      const h = harness();
      script(h, range(120));
      const preview = await h.importContent.inspect(LOCAL, { url: SPACE });
      const { body } = await h.importContent.import(LOCAL, importOf([chosen(SPACE, [70, 3, 71], preview.previewId)]));
      expect(listings(h)).toBe(1);
      expect(h.platforms.bilibili.resolvedEntries.at(-1)).toEqual([bvid(70), bvid(71)]);
      expect(body.contentIds.map((id) => videoOf(h, id))).toEqual([70, 3, 71]);
      expect(orderOf(h, platformCollection(h)?.id as string)).toEqual([3, 70, 71]);
      // An entry the live listing does not have is the request's mistake, not a stale preview.
      expect(await codeOf(() => h.importContent.import(LOCAL, importOf([chosen(SPACE, [500], preview.previewId)])))).toBe("invalid_request");
    });

    it("lists the first COLLECTION_PREVIEW_ITEMS_MAX entries of a larger collection, with its total", async () => {
      const h = harness();
      script(h, range(COLLECTION_PREVIEW_ITEMS_MAX + 5), { totalCount: COLLECTION_PREVIEW_ITEMS_MAX + 5 });
      const preview = await h.importContent.inspect(LOCAL, { url: SPACE });
      expect(preview).toMatchObject({ itemCount: COLLECTION_PREVIEW_ITEMS_MAX, truncated: true, totalCount: COLLECTION_PREVIEW_ITEMS_MAX + 5 });
      const error = await errorOf(() => h.importContent.import(LOCAL, request({}, SPACE)));
      expect(error).toMatchObject({ code: "invalid_request.batch_too_large", details: { itemCount: COLLECTION_PREVIEW_ITEMS_MAX + 5 } });
    });

    it("lists again after the preview expires, keeping the user's choice and order when the platform reordered or added entries", async () => {
      const h = harness();
      script(h, range(4));
      const { service, clock } = clocked(h);
      const preview = await service.inspect(LOCAL, { url: SPACE });
      clock.now += COLLECTION_PREVIEW_TTL_MS;
      script(h, [3, 9, 2, 1, 0]);
      expect(await codeOf(() => service.inspect(LOCAL, { url: SPACE, previewId: preview.previewId as string, offset: 0 }))).toBe("conflict.collection_preview_stale");
      const { body } = await service.import(LOCAL, importOf([chosen(SPACE, [1, 3], preview.previewId)]));
      expect(listings(h)).toBe(2);
      expect(body.contentIds.map((id) => videoOf(h, id))).toEqual([1, 3]);
      expect(orderOf(h, platformCollection(h)?.id as string)).toEqual([3, 1]);
    });

    it("answers a stale preview when an expired preview's chosen entry is gone", async () => {
      const h = harness();
      script(h, range(4));
      const { service, clock } = clocked(h);
      const preview = await service.inspect(LOCAL, { url: SPACE });
      clock.now += COLLECTION_PREVIEW_TTL_MS;
      script(h, [0, 1, 3]);
      expect(await codeOf(() => service.import(LOCAL, importOf([chosen(SPACE, [1, 2], preview.previewId)])))).toBe("conflict.collection_preview_stale");
      expect(countRows(h.db, "content")).toBe(0);
    });

    it("never serves another user's preview, nor one of another collection or login state", async () => {
      const h = harness();
      script(h, range(3));
      script(h, range(3), { sid: 3 });
      const mine = await h.importContent.inspect(LOCAL, { url: SPACE });
      const previewId = mine.previewId as string;
      expect(await codeOf(() => h.importContent.inspect(BOB, { url: SPACE, previewId }))).toBe("conflict.collection_preview_stale");
      expect(await codeOf(() => h.importContent.inspect(LOCAL, { url: OTHER_SPACE, previewId }))).toBe("conflict.collection_preview_stale");
      // Bob's import lists the collection itself.
      await h.importContent.import(BOB, importOf([chosen(SPACE, [1], previewId)]));
      expect(listings(h)).toBe(2);
      h.platformAccounts.putCookies(LOCAL, "bilibili", "bili_session=<placeholder>");
      expect(await codeOf(() => h.importContent.inspect(LOCAL, { url: SPACE, previewId }))).toBe("conflict.collection_preview_stale");
    });

    it("tells each entry's state against the platform collection's local collection or the one asked for", async () => {
      const h = harness();
      const modelRef = configureLlm(h);
      script(h, range(6), { unavailable: [5] });
      await h.importContent.import(LOCAL, importOf([chosen(SPACE, [3]), { url: video(1) }, { url: video(4) }], { collection: { name: "Mine" }, settings: { autoProofread: true, modelRef } }));
      await drain(h);
      await h.scheduler.stop();
      const contentId = (n: number) => h.repository.withTransaction((scope) => scope.contents.findByPlatformIdentity(LOCAL.userId, { kind: "bilibili", platformContentId: bvid(n), platformPartId: `${bvid(n)}-cid` }))?.id;
      h.trash.trash(LOCAL, contentId(4) as string);
      await h.importContent.import(LOCAL, request({}, video(2)));
      const states = (preview: Awaited<ReturnType<Harness["importContent"]["inspect"]>>) =>
        preview.items?.map((item) => [item.index, item.state, item.contentId, item.title, item.unavailableReason]);

      const platform = await h.importContent.inspect(LOCAL, { url: SPACE });
      expect(platform.localCollection).toEqual({ id: platformCollection(h)?.id, name: "Course 2" });
      expect(states(platform)).toEqual([
        [0, "new", undefined, "Lecture 0", undefined],
        [1, "in_library", contentId(1), "Lecture 1", undefined],
        [2, "processing", contentId(2), "Lecture 2", undefined],
        [3, "in_collection", contentId(3), "Lecture 3", undefined],
        [4, "trashed", contentId(4), "Lecture 4", undefined],
        [5, "unavailable", undefined, undefined, "private"],
      ]);
      expect(platform.items?.[5]?.durationMs).toBeUndefined();

      const mine = h.collections.list(LOCAL).items.find((collection) => collection.name === "Mine");
      const asked = await h.importContent.inspect(LOCAL, { url: SPACE, collectionId: mine?.id as string });
      expect(asked.localCollection).toEqual({ id: mine?.id, name: "Mine" });
      expect(states(asked)?.map(([index, state]) => [index, state])).toEqual([
        [0, "new"],
        [1, "in_collection"],
        [2, "processing"],
        [3, "in_collection"],
        [4, "trashed"],
        [5, "unavailable"],
      ]);
      expect(await codeOf(() => h.importContent.inspect(BOB, { url: SPACE, collectionId: mine?.id as string }))).toBe("not_found");
      // The import and the two previews; the refused one never went online.
      expect(listings(h)).toBe(3);
      expect(countRows(h.db, "content")).toBe(4);
    });
  });

  describe("Idempotency-Key with chosen entries", () => {
    it("replays the first answer without going online or creating Tasks; another preview id is another request", async () => {
      const h = harness();
      script(h, range(3));
      const preview = await h.importContent.inspect(LOCAL, { url: SPACE });
      const body = importOf([chosen(SPACE, [2, 0], preview.previewId)], { confirmCollections: true });
      const first = await h.importContent.import(LOCAL, body, "confirm-1");
      const calls = h.platforms.bilibili.calls.length;
      const replay = await h.importContent.import(LOCAL, body, "confirm-1");
      expect(replay).toEqual({ ...first, replayed: true });
      expect(h.platforms.bilibili.calls).toHaveLength(calls);
      expect(countRows(h.db, "task")).toBe(2);
      expect(countRows(h.db, "import_batch")).toBe(1);
      const reread = await h.importContent.inspect(LOCAL, { url: SPACE });
      const changed = importOf([chosen(SPACE, [2, 0], reread.previewId)], { confirmCollections: true });
      expect(await codeOf(() => h.importContent.import(LOCAL, changed, "confirm-1"))).toBe("idempotency_conflict");
      const fresh = await h.importContent.import(LOCAL, changed, "confirm-2");
      expect(fresh.replayed).toBe(false);
      // The unfinished Tasks are reused: a new confirmation of the same entries starts nothing new.
      expect(fresh.body.taskIds).toEqual(first.body.taskIds);
      expect(countRows(h.db, "task")).toBe(2);
    });
  });
});

describe("links checked before import", () => {
  const NOTE = "64e0a1b2c3d4e5f600112233";
  const note = (token?: string, source = "pc_feed") =>
    `https://www.xiaohongshu.com/explore/${NOTE}${token === undefined ? "" : `?xsec_token=${token}&xsec_source=${source}`}`;
  const VIDEO = "7301234567890123456";
  const OTHER = "7301234567890123457";
  const MIX = "7300000000000000001";
  const DOUYIN_VIDEO = `https://www.douyin.com/video/${VIDEO}`;
  const DOUYIN_MIX = `https://www.douyin.com/collection/${MIX}`;
  const checksOf = (h: Harness) => h.platforms.xiaohongshu.callsOf("precheck").length;
  const rows = (h: Harness) => ["content", "task", "import_batch"].map((table) => countRows(h.db, table));

  it("imports a checked video with the title and duration the check read", async () => {
    const h = harness();
    h.platforms.xiaohongshu.video(NOTE, { metadata: { title: "番茄牛腩面", durationMs: 284_867 } });
    const { status, body } = await h.importContent.import(LOCAL, request({}, note("xxxxtok1")));
    expect(status).toBe(202);
    expect(contentOf(h, body.contentIds[0])).toMatchObject({
      source: { kind: "xiaohongshu", sourceUrl: note("xxxxtok1"), platformContentId: NOTE },
      title: "番茄牛腩面",
      durationMs: 284_867,
    });
    expect(body.taskIds).toHaveLength(1);
    expect(body).not.toHaveProperty("sourceUrlUpdates");
  });

  it("refuses the whole request for a link known not to work, naming it, and writes nothing", async () => {
    const h = harness();
    h.platforms.xiaohongshu.checks.set(NOTE, { result: "rejected", reason: "not_video" });
    const refused = await errorOf(() => h.importContent.import(LOCAL, { items: [{ url: WATCH }, { url: note("xxxxtok1") }], settings: { autoProofread: true } }));
    expect(refused).toMatchObject({ code: "invalid_request.not_video", details: { urls: [note("xxxxtok1")] } });
    expect(rows(h)).toEqual([0, 0, 0]);

    h.platforms.xiaohongshu.checks.set(NOTE, { result: "rejected", reason: "link_expired" });
    expect(await errorOf(() => h.importContent.import(LOCAL, request({}, note("xxxxtok1"))))).toMatchObject({
      code: "invalid_request.link_expired",
      details: { urls: [note("xxxxtok1")] },
    });
    // Choosing to import anyway does not apply to a link known not to work.
    expect(await codeOf(() => h.importContent.import(LOCAL, { items: [{ url: note("xxxxtok1"), acceptUnverified: true }], settings: { autoProofread: true } }))).toBe(
      "invalid_request.link_expired",
    );
    expect(rows(h)).toEqual([0, 0, 0]);
  });

  it("refuses a link that could not be verified until the user accepts it", async () => {
    const h = harness();
    h.platforms.xiaohongshu.checks.set(NOTE, { result: "unverified" });
    h.platforms.douyin.checks.set(VIDEO, { result: "unverified" });
    const body = { items: [{ url: note("xxxxtok1") }, { url: DOUYIN_VIDEO }], settings: { autoProofread: true } };
    expect(await errorOf(() => h.importContent.import(LOCAL, body))).toMatchObject({
      code: "invalid_request.link_unverified",
      details: { urls: [note("xxxxtok1"), DOUYIN_VIDEO] },
    });
    expect(rows(h)).toEqual([0, 0, 0]);

    const accepted = await h.importContent.import(LOCAL, { ...body, items: body.items.map((item) => ({ ...item, acceptUnverified: true })) });
    expect(accepted.body.contentIds).toHaveLength(2);
    expect(accepted.body.taskIds).toHaveLength(2);
    // Nothing was read, so the source stage fills the title.
    expect(contentOf(h, accepted.body.contentIds[0])?.title).toBeUndefined();
  });

  it("answers a library link from the library without asking the platform, on inspect and import", async () => {
    const h = harness();
    const first = await h.importContent.import(LOCAL, request({}, note("xxxxtok1")));
    const contentId = first.body.contentIds[0] as string;
    const calls = h.platforms.xiaohongshu.calls.length;
    for (const url of [note("xxxxtok1"), note()]) {
      expect(await h.importContent.inspect(LOCAL, { url })).toEqual({ kind: "single", canonicalUrl: url, contentId });
      const again = await h.importContent.import(LOCAL, request({}, url));
      expect(again.body.contentIds).toEqual([contentId]);
      expect(again.body.taskIds).toEqual(first.body.taskIds);
      expect(again.body).not.toHaveProperty("sourceUrlUpdates");
    }
    expect(h.platforms.xiaohongshu.calls).toHaveLength(calls);
    expect(contentOf(h, contentId)?.source.sourceUrl).toBe(note("xxxxtok1"));
  });

  it("inspects a new link with what the check found, and its collection", async () => {
    const h = harness();
    h.platforms.xiaohongshu.video(NOTE, { metadata: { title: "番茄牛腩面", durationMs: 284_867 } });
    expect(await h.importContent.inspect(LOCAL, { url: note("xxxxtok1") })).toEqual({
      kind: "single",
      canonicalUrl: note("xxxxtok1"),
      title: "番茄牛腩面",
      check: { result: "video", title: "番茄牛腩面", durationMs: 284_867 },
    });
    h.platforms.xiaohongshu.checks.set(note("xxxxtok2"), { result: "rejected", reason: "not_video" });
    expect(await h.importContent.inspect(LOCAL, { url: note("xxxxtok2") })).toEqual({ kind: "single", canonicalUrl: note("xxxxtok2"), check: { result: "rejected", reason: "not_video" } });

    const related = { platformCollectionId: `douyin:${MIX}`, title: "秦汉逐鹿", itemCount: 3, index: 2, canonicalUrl: DOUYIN_MIX };
    h.platforms.douyin.checks.set(VIDEO, { result: "video", metadata: { title: "第二集", durationMs: 190_000, subtitleTracks: [], description: { state: "unknown" } }, relatedCollection: related });
    expect(await h.importContent.inspect(LOCAL, { url: DOUYIN_VIDEO })).toMatchObject({ check: { result: "video", title: "第二集" }, relatedCollection: related });
    expect(rows(h)).toEqual([0, 0, 0]);
  });

  it("asks the platform once from inspect to import for the same user and link, and again for another link or user", async () => {
    const h = harness();
    await h.importContent.inspect(LOCAL, { url: note("xxxxtok1") });
    await h.importContent.inspect(LOCAL, { url: note("xxxxtok2") });
    expect(checksOf(h)).toBe(2);
    await h.importContent.import(LOCAL, request({}, note("xxxxtok1")));
    expect(checksOf(h)).toBe(2);
    await h.importContent.inspect(BOB, { url: note("xxxxtok1") });
    expect(checksOf(h)).toBe(3);
  });

  it("replaces the stored link with a verified new one in the same transaction, without touching updatedAt", async () => {
    const h = harness();
    const first = await h.importContent.import(LOCAL, request({}, note("xxxxtok1")));
    const contentId = first.body.contentIds[0] as string;
    const before = contentOf(h, contentId);
    const updated = await h.importContent.import(LOCAL, request({}, note("xxxxtok2", "app_share")));
    expect(updated.body.contentIds).toEqual([contentId]);
    expect(updated.body.sourceUrlUpdates).toEqual([{ contentId, result: "updated" }]);
    expect(contentOf(h, contentId)?.source.sourceUrl).toBe(note("xxxxtok2", "app_share"));
    expect(contentOf(h, contentId)?.updatedAt).toBe(before?.updatedAt);

    for (const check of [{ result: "rejected", reason: "link_expired" } as const, { result: "unverified" } as const, amberError("source_unreachable", "scripted")]) {
      h.platforms.xiaohongshu.checks.set(note("xxxxbad"), check);
      const kept = await h.importContent.import(LOCAL, request({}, note("xxxxbad")));
      expect(kept.body.sourceUrlUpdates).toEqual([{ contentId, result: "kept" }]);
      expect(contentOf(h, contentId)?.source.sourceUrl).toBe(note("xxxxtok2", "app_share"));
    }

    // The replacement is part of the import: an import that fails writes no link either.
    const rolledBack = await errorOf(() => h.importContent.import(LOCAL, request({ templateId: "no-such-template" }, note("xxxxtok3"))));
    expect(rolledBack).toBeDefined();
    expect(contentOf(h, contentId)?.source.sourceUrl).toBe(note("xxxxtok2", "app_share"));
  });

  it("does not check a new link without access parameters or equal to the stored one", async () => {
    const h = harness();
    const first = await h.importContent.import(LOCAL, request({}, note("xxxxtok1")));
    const checks = checksOf(h);
    for (const url of [note(), note("xxxxtok1")]) {
      const again = await h.importContent.import(LOCAL, request({}, url));
      expect(again.body).not.toHaveProperty("sourceUrlUpdates");
    }
    expect(checksOf(h)).toBe(checks);
    expect(contentOf(h, first.body.contentIds[0])?.source.sourceUrl).toBe(note("xxxxtok1"));
  });

  it("skips image posts when a whole collection is imported, and counts only what it imports", async () => {
    const h = harness();
    const id = (n: number) => `73012345678901${String(n).padStart(5, "0")}`;
    const entry = (n: number, image = false) => ({
      platformContentId: id(n),
      canonicalUrl: `https://www.douyin.com/video/${id(n)}`,
      ...(image ? { unavailable: "not_video" as const } : {}),
    });
    h.platforms.douyin.collections.set(`douyin:${MIX}`, { title: "合集", items: [entry(0), entry(1, true), entry(2)] });
    const whole = await h.importContent.import(LOCAL, { items: [{ url: DOUYIN_MIX }], settings: { autoProofread: true } });
    expect(whole.body.contentIds).toHaveLength(2);
    const imported = whole.body.contentIds.map((contentId) => contentOf(h, contentId)?.source.platformContentId);
    expect(imported).toEqual([id(0), id(2)]);
    // Chosen explicitly, an image post is refused like any entry that cannot be imported.
    expect(await codeOf(() => h.importContent.import(LOCAL, { items: [{ url: DOUYIN_MIX, entries: [id(1)] }], settings: { autoProofread: true } }))).toBe("invalid_request");

    const full = harness();
    const items = [...Array.from({ length: IMPORT_BATCH_MAX }, (_, n) => entry(n)), entry(IMPORT_BATCH_MAX, true)];
    full.platforms.douyin.collections.set(`douyin:${MIX}`, { title: "合集", items });
    const atLimit = await full.importContent.import(LOCAL, { items: [{ url: DOUYIN_MIX }], settings: { autoProofread: true } });
    expect(atLimit.body.contentIds).toHaveLength(IMPORT_BATCH_MAX);
  });

  it("imports the current video once when a collection is chosen from it, and a cancelled preview writes nothing", async () => {
    const h = harness();
    const entry = (id: string) => ({ platformContentId: id, canonicalUrl: `https://www.douyin.com/video/${id}` });
    h.platforms.douyin.collections.set(`douyin:${MIX}`, { title: "秦汉逐鹿", items: [entry(VIDEO), entry(OTHER)] });
    const preview = await h.importContent.inspect(LOCAL, { url: DOUYIN_MIX });
    expect(preview.items?.map((item) => item.state)).toEqual(["new", "new"]);
    // Leaving the preview: nothing was written.
    expect(rows(h)).toEqual([0, 0, 0]);

    const chosen = await h.importContent.import(LOCAL, {
      items: [{ url: DOUYIN_VIDEO }, { url: DOUYIN_MIX, entries: [VIDEO, OTHER], previewId: preview.previewId as string }],
      settings: { autoProofread: true },
      confirmCollections: true,
    });
    expect(chosen.body.contentIds).toHaveLength(2);
    expect(countRows(h.db, "content")).toBe(2);
    expect(countRows(h.db, "task")).toBe(2);

    const again = await h.importContent.import(LOCAL, { items: [{ url: DOUYIN_MIX, entries: [VIDEO, OTHER] }], settings: { autoProofread: true }, confirmCollections: true });
    expect(again.body.contentIds).toEqual(chosen.body.contentIds);
    expect(countRows(h.db, "content")).toBe(2);
  });
});

describe("the collection a pasted video belongs to", () => {
  const SEASON = { platformCollectionId: "bilibili:season:2", title: "操作系统", itemCount: 12, index: 3, canonicalUrl: "https://space.bilibili.com/1/lists/2?type=season" };
  const VIDEO = "7301234567890123456";
  const DOUYIN_VIDEO = `https://www.douyin.com/video/${VIDEO}`;
  const MIX = { platformCollectionId: "douyin:7300000000000000001", title: "秦汉逐鹿", itemCount: 3, index: 2, canonicalUrl: "https://www.douyin.com/collection/7300000000000000001" };
  const callsOf = (h: Harness, platform: "bilibili" | "douyin", method: string) => h.platforms[platform].callsOf(method).length;

  it("answers a single-part bilibili video with its library state and its collection in one response", async () => {
    const h = harness();
    h.platforms.bilibili.relate(BVID, SEASON);
    expect(await h.importContent.inspect(LOCAL, { url: LINK })).toEqual({ kind: "single", canonicalUrl: LINK, relatedCollection: SEASON });
    const imported = await h.importContent.import(LOCAL, request());
    expect(await h.importContent.inspect(LOCAL, { url: LINK })).toEqual({
      kind: "single",
      canonicalUrl: LINK,
      contentId: imported.body.contentIds[0],
      relatedCollection: SEASON,
    });
    expect(callsOf(h, "bilibili", "findRelatedCollection")).toBe(2);
    expect(countRows(h.db, "collection")).toBe(0);
  });

  it("leaves the collection out for a multi-part bilibili video, one in no collection, and one whose collection cannot be read", async () => {
    const h = harness();
    threeParts(h);
    h.platforms.bilibili.relate(BVID, SEASON);
    expect(await h.importContent.inspect(LOCAL, { url: LINK })).toMatchObject({ kind: "multipart" });
    expect(await h.importContent.inspect(LOCAL, { url: `${LINK}?p=2` })).toEqual({ kind: "single", canonicalUrl: `${LINK}?p=2`, title: "Lecture 2" });
    expect(callsOf(h, "bilibili", "findRelatedCollection")).toBe(0);

    const loose = bvid(7);
    h.platforms.bilibili.relate(loose, undefined);
    expect(await h.importContent.inspect(LOCAL, { url: `https://www.bilibili.com/video/${loose}` })).toEqual({
      kind: "single",
      canonicalUrl: `https://www.bilibili.com/video/${loose}`,
    });
    const unreadable = bvid(8);
    h.platforms.bilibili.relate(unreadable, amberError("source_unreachable", "scripted"));
    expect(await h.importContent.inspect(LOCAL, { url: `https://www.bilibili.com/video/${unreadable}` })).toEqual({
      kind: "single",
      canonicalUrl: `https://www.bilibili.com/video/${unreadable}`,
    });
  });

  it("answers a Douyin video in the library at once, and its collection only when asked again", async () => {
    const h = harness();
    h.platforms.douyin.relate(VIDEO, MIX);
    h.platforms.douyin.checks.set(VIDEO, { result: "unverified" });
    const imported = await h.importContent.import(LOCAL, { items: [{ url: DOUYIN_VIDEO, acceptUnverified: true }], settings: { autoProofread: true } });
    const contentId = imported.body.contentIds[0] as string;
    const calls = h.platforms.douyin.calls.length;

    expect(await h.importContent.inspect(LOCAL, { url: DOUYIN_VIDEO })).toEqual({ kind: "single", canonicalUrl: DOUYIN_VIDEO, contentId, collectionCheck: "available" });
    expect(h.platforms.douyin.calls).toHaveLength(calls);

    expect(await h.importContent.inspect(LOCAL, { url: DOUYIN_VIDEO, discoverCollection: true })).toEqual({
      kind: "single",
      canonicalUrl: DOUYIN_VIDEO,
      contentId,
      relatedCollection: MIX,
    });
    expect(h.platforms.douyin.calls.slice(calls).map((call) => call.method)).toEqual(["findRelatedCollection"]);

    h.platforms.douyin.relate(VIDEO, undefined);
    expect(await h.importContent.inspect(LOCAL, { url: DOUYIN_VIDEO, discoverCollection: true })).toEqual({ kind: "single", canonicalUrl: DOUYIN_VIDEO, contentId });
  });

  it("names a Douyin video's collection from what the import check read moments ago, without asking again", async () => {
    const h = harness();
    h.platforms.douyin.relate(VIDEO, MIX);
    h.platforms.douyin.checks.set(VIDEO, { result: "video", metadata: { title: "第二集", durationMs: 190_000, subtitleTracks: [], description: { state: "unknown" } }, relatedCollection: MIX });
    const imported = await h.importContent.import(LOCAL, { items: [{ url: DOUYIN_VIDEO }], settings: { autoProofread: true } });
    expect(await h.importContent.inspect(LOCAL, { url: DOUYIN_VIDEO, discoverCollection: true })).toEqual({
      kind: "single",
      canonicalUrl: DOUYIN_VIDEO,
      contentId: imported.body.contentIds[0],
      relatedCollection: MIX,
    });
    expect(callsOf(h, "douyin", "findRelatedCollection")).toBe(0);
    expect(callsOf(h, "douyin", "precheck")).toBe(1);
  });

  it("answers a Douyin video not in the library as before: the check brings its collection, asked or not", async () => {
    const h = harness();
    h.platforms.douyin.relate(VIDEO, MIX);
    h.platforms.douyin.checks.set(VIDEO, { result: "video", metadata: { title: "第二集", durationMs: 190_000, subtitleTracks: [], description: { state: "unknown" } }, relatedCollection: MIX });
    const expected = { kind: "single", canonicalUrl: DOUYIN_VIDEO, title: "第二集", check: { result: "video", title: "第二集", durationMs: 190_000 }, relatedCollection: MIX };
    expect(await h.importContent.inspect(LOCAL, { url: DOUYIN_VIDEO })).toEqual(expected);
    expect(await h.importContent.inspect(LOCAL, { url: DOUYIN_VIDEO, discoverCollection: true })).toEqual(expected);
    expect(callsOf(h, "douyin", "findRelatedCollection")).toBe(0);
  });

  it("offers no collection check for a library link of a platform that names no collection", async () => {
    const h = harness();
    const NOTE = "64e0a1b2c3d4e5f600112233";
    const url = `https://www.xiaohongshu.com/explore/${NOTE}?xsec_token=xxxxtok1&xsec_source=pc_feed`;
    const imported = await h.importContent.import(LOCAL, request({}, url));
    const answer = { kind: "single", canonicalUrl: url, contentId: imported.body.contentIds[0] };
    expect(await h.importContent.inspect(LOCAL, { url })).toEqual(answer);
    expect(await h.importContent.inspect(LOCAL, { url, discoverCollection: true })).toEqual(answer);
  });
});

describe("choosing to transcribe instead of using the platform's subtitles", () => {
  const SPACE = "https://space.bilibili.com/1/lists/2?type=season";
  const requestOf = (taskId: string | undefined) => JSON.parse(taskOf(h0(), taskId as string).requestJson) as Record<string, unknown>;
  let current: Harness | undefined;
  const h0 = () => current as Harness;
  function fresh(): Harness {
    current = harness();
    return current;
  }

  it("writes the choice into the request only when it is transcription; the default and an explicit platform choice store nothing", async () => {
    const h = fresh();
    const asr = await h.importContent.import(LOCAL, request({ transcriptSource: "asr" }, `https://www.bilibili.com/video/${bvid(1)}`));
    expect(requestOf(asr.body.taskIds[0])).toMatchObject({ transcriptSource: "asr" });
    for (const [index, settings] of [{}, { transcriptSource: "platform" }].entries()) {
      const answer = await h.importContent.import(LOCAL, importRequestSchema.parse(request(settings, `https://www.bilibili.com/video/${bvid(2 + index)}`)));
      expect(requestOf(answer.body.taskIds[0])).not.toHaveProperty("transcriptSource");
    }
  });

  it("refuses transcription together with an initial subtitle for the whole batch, naming each item, before going online or writing anything", async () => {
    const h = fresh();
    const body = {
      items: [{ url: WATCH }, { url: "https://www.youtube.com/watch?v=aaaaaaaaaaa", initialSubtitle: { text: SRT, language: "en" } }],
      settings: { autoProofread: true, transcriptSource: "asr" as const },
    };
    const error = await errorOf(() => h.importContent.import(LOCAL, body));
    expect(error?.code).toBe("invalid_request");
    expect(error?.userMessage).toContain("settings.transcriptSource");
    expect(error?.userMessage).toContain("items[1].initialSubtitle");
    expect(error?.userMessage).not.toContain("items[0]");
    expect(h.platforms.youtube.calls).toEqual([]);
    for (const table of ["content", "import_batch", "task", "transcript_revision"]) {
      expect(countRows(h.db, table)).toBe(0);
    }
    // The same subtitle with the default choice is accepted.
    const accepted = await h.importContent.import(LOCAL, { ...body, settings: { autoProofread: true } });
    expect(accepted.body.contentIds).toHaveLength(2);
  });

  it("reuses the unfinished Task when the same settings are sent again, and refuses the default while it holds the lane", async () => {
    const h = fresh();
    const first = await h.importContent.import(LOCAL, request({ transcriptSource: "asr" }));
    const again = await h.importContent.import(LOCAL, request({ transcriptSource: "asr" }));
    expect(again.body.taskIds).toEqual(first.body.taskIds);
    // The running Task has since produced a primary: the same settings still reuse it.
    givePrimary(h, first.body.contentIds[0] as string);
    const afterPrimary = await h.importContent.import(LOCAL, request({ transcriptSource: "asr" }));
    expect(afterPrimary.body.taskIds).toEqual(first.body.taskIds);
    expect(countRows(h.db, "task")).toBe(1);

    const other = fresh();
    await other.importContent.import(LOCAL, request({ transcriptSource: "asr" }));
    expect(await codeOf(() => other.importContent.import(LOCAL, request()))).toBe("conflict.mutation_lane");
  });

  it("with a primary, answers exactly as the default does: the same Task, or the same regenerate_summary without the choice", async () => {
    const h = fresh();
    const modelRef = configureLlm(h);
    const first = await summarized(h, { modelRef });
    expect(taskOf(h, first.body.taskIds[0] as string).statusProjection).toBe("succeeded");
    const same = await h.importContent.import(LOCAL, request({ modelRef, transcriptSource: "asr" }));
    expect(same.body.taskIds).toEqual(first.body.taskIds);
    expect(countRows(h.db, "task")).toBe(1);

    await h.scheduler.stop();
    const changed = await h.importContent.import(LOCAL, request({ modelRef, outputLanguage: "en", transcriptSource: "asr" }));
    const summary = taskOf(h, changed.body.taskIds[0] as string);
    expect(summary.kind).toBe("regenerate_summary");
    expect(JSON.parse(summary.requestJson)).not.toHaveProperty("transcriptSource");
    // The default sent next is the same intent as that unfinished summary Task.
    const byDefault = await h.importContent.import(LOCAL, request({ modelRef, outputLanguage: "en" }));
    expect(byDefault.body.taskIds).toEqual(changed.body.taskIds);
  });

  it("with a primary after a failed pass, starts the new pass without the choice, and the same settings reuse it", async () => {
    const h = fresh();
    h.executors.source = { run: async () => Promise.reject(amberError("paid_content")) };
    const failing = await h.importContent.import(LOCAL, request());
    await drain(h);
    await h.scheduler.stop();
    expect(taskOf(h, failing.body.taskIds[0] as string).statusProjection).toBe("failed");
    givePrimary(h, failing.body.contentIds[0] as string);
    const next = await h.importContent.import(LOCAL, request({ transcriptSource: "asr" }));
    expect(taskOf(h, next.body.taskIds[0] as string).kind).toBe("process_content");
    expect(requestOf(next.body.taskIds[0])).not.toHaveProperty("transcriptSource");
    const again = await h.importContent.import(LOCAL, request({ transcriptSource: "asr" }));
    expect(again.body.taskIds).toEqual(next.body.taskIds);
  });

  it("without a primary, keeps the choice in the new pass: after a succeeded default pass, after a failure and after a cancellation", async () => {
    const h = fresh();
    const modelRef = configureLlm(h);
    const first = await h.importContent.import(LOCAL, request({ modelRef }));
    await drain(h);
    expect(taskOf(h, first.body.taskIds[0] as string).statusProjection).toBe("succeeded");
    const afterSuccess = await h.importContent.import(LOCAL, request({ modelRef, transcriptSource: "asr" }));
    expect(afterSuccess.body.taskIds).not.toEqual(first.body.taskIds);
    expect(taskOf(h, afterSuccess.body.taskIds[0] as string).kind).toBe("process_content");
    expect(requestOf(afterSuccess.body.taskIds[0])).toMatchObject({ transcriptSource: "asr" });

    const failed = fresh();
    failed.executors.source = { run: async () => Promise.reject(amberError("paid_content")) };
    const failing = await failed.importContent.import(LOCAL, request());
    await drain(failed);
    expect(taskOf(failed, failing.body.taskIds[0] as string).statusProjection).toBe("failed");
    const afterFailure = await failed.importContent.import(LOCAL, request({ transcriptSource: "asr" }));
    expect(afterFailure.body.taskIds).not.toEqual(failing.body.taskIds);
    expect(requestOf(afterFailure.body.taskIds[0])).toMatchObject({ kind: "process_content", transcriptSource: "asr" });

    const cancelledHarness = fresh();
    const cancelled = await cancelledHarness.importContent.import(LOCAL, request());
    cancelledHarness.tasks.cancel(LOCAL, cancelled.body.taskIds[0] as string);
    expect(taskOf(cancelledHarness, cancelled.body.taskIds[0] as string).statusProjection).toBe("cancelled");
    const afterCancel = await cancelledHarness.importContent.import(LOCAL, request({ transcriptSource: "asr" }));
    expect(afterCancel.body.taskIds).not.toEqual(cancelled.body.taskIds);
    expect(requestOf(afterCancel.body.taskIds[0])).toMatchObject({ kind: "process_content", transcriptSource: "asr" });
  });

  it("decides part by part on a multi-part submission", async () => {
    const h = fresh();
    const modelRef = configureLlm(h);
    threeParts(h);
    const first = await h.importContent.import(LOCAL, { items: [{ url: LINK, parts: "all" }], settings: { autoProofread: true, modelRef } });
    await drain(h);
    await h.scheduler.stop();
    givePrimary(h, first.body.contentIds[0] as string);
    const again = await h.importContent.import(LOCAL, { items: [{ url: LINK, parts: "all" }], settings: { autoProofread: true, modelRef, transcriptSource: "asr" } });
    expect(again.body.contentIds).toEqual(first.body.contentIds);
    const tasks = again.body.taskIds.map((id) => taskOf(h, id));
    // The part with a primary is answered as the default would be; the others start over transcribing.
    expect(tasks.map((task) => task.kind)).toEqual(["regenerate_summary", "process_content", "process_content"]);
    expect(JSON.parse(tasks[0]?.requestJson as string)).not.toHaveProperty("transcriptSource");
    expect(tasks.slice(1).map((task) => (JSON.parse(task.requestJson) as { transcriptSource?: string }).transcriptSource)).toEqual(["asr", "asr"]);
  });

  it("decides entry by entry on a collection", async () => {
    const h = fresh();
    h.platforms.bilibili.collections.set("1_2", {
      title: "Course",
      items: [0, 1].map((i) => ({ platformContentId: bvid(i), platformPartId: `${bvid(i)}-cid`, title: `Lecture ${i + 1}`, canonicalUrl: `https://www.bilibili.com/video/${bvid(i)}` })),
    });
    const modelRef = configureLlm(h);
    const first = await h.importContent.import(LOCAL, request({ modelRef }, SPACE));
    await drain(h);
    await h.scheduler.stop();
    givePrimary(h, first.body.contentIds[1] as string);
    const again = await h.importContent.import(LOCAL, request({ modelRef, transcriptSource: "asr" }, SPACE));
    const tasks = again.body.taskIds.map((id) => taskOf(h, id));
    expect(tasks.map((task) => task.kind)).toEqual(["process_content", "regenerate_summary"]);
    expect(JSON.parse(tasks[0]?.requestJson as string)).toMatchObject({ transcriptSource: "asr" });
    expect(JSON.parse(tasks[1]?.requestJson as string)).not.toHaveProperty("transcriptSource");
  });
});
