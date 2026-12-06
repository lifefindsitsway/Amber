import { monotonicFactory } from "ulid";
import { COLLECTION_PREVIEW_ITEMS_MAX, COLLECTION_PREVIEW_PAGE_SIZE, IMPORT_BATCH_MAX, SUBTITLE_IMPORT_MAX_BYTES, UI_LANGUAGE_DEFAULT } from "../../shared/defaults.ts";
import type { CollectionEntryState, ImportItem, ImportRequest, ImportResponse, InspectRequest, InspectResponse } from "../../shared/dto/import.ts";
import { PLATFORM_CAPABILITIES } from "../../shared/platforms.ts";
import type { DiarizationRequest } from "../../shared/dto/speaker.ts";
import { BYTES_PER_MB } from "../../shared/units.ts";
import { canonicalJson } from "../domain/canonical-json.ts";
import type { Collection } from "../domain/collection.ts";
import { mergeCollectionOrder } from "../domain/collection-merge.ts";
import { platformContentKey, trashPurgeAt, type Content, type ContentSource } from "../domain/content.ts";
import type { AsrModelRef, ModelRef, PromptRef } from "../domain/model-ref.ts";
import { promptIdsOf } from "../domain/prompts.ts";
import { AmberError, amberError } from "../domain/errors.ts";
import type { Task } from "../domain/task.ts";
import {
  intentDifferences,
  sameIntent,
  type ProcessContentRequest,
  type RegenerateSummaryRequest,
} from "../domain/task-request.ts";
import type { Platform } from "../domain/platform.ts";
import type { RequestPrincipal } from "../domain/user.ts";
import type {
  ParsedPlatformUrl,
  PlatformCollectionEntry,
  PlatformCollectionItem,
  PlatformContentRef,
  PlatformCredential,
  PlatformImportCheck,
  PlatformPart,
  PlatformRelatedCollection,
  PlatformSourceAdapter,
} from "../ports/platform-source.ts";
import type { Repository, RepositoryScope } from "../ports/repository.ts";
import { diskLowError, type DiskUsageProbe } from "../pipeline/disk-watermark.ts";
import type { TaskEventBus } from "../pipeline/events.ts";
import type { FairSemaphore } from "../pipeline/fair-semaphore.ts";
import { laneConflict, laneKeys, mutationLaneError } from "../pipeline/lane.ts";
import { isTerminalProjection } from "../pipeline/projection.ts";
import { expiringOnRefusal } from "../pipeline/stages/platform-access.ts";
import { type Outbox, transact } from "../pipeline/publish.ts";
import { modelRefProblem } from "../pipeline/requirements.ts";
import type { InstanceSettingsSource } from "../pipeline/scheduler.ts";
import { createTask } from "../pipeline/task-state.ts";
import { CollectionPreviewCache, type CollectionPreview, type CollectionPreviewBinding } from "./collection-preview-cache.ts";
import { freezePromptRefs } from "./prompts.ts";
import { freezeSpeakerContext } from "./speaker-context.ts";
import { jsonRequestDigest, runIdempotent, type IdempotentResult } from "./idempotency.ts";
import { PlatformDetailReuse } from "./platform-detail-reuse.ts";
import type { PlatformRegistry } from "./platforms.ts";
import { asrModelRefForSubmission, diarizationForSubmission, type AsrDescriptorSource } from "./settings.ts";
import { prepareInitialSubtitle, writeInitialSubtitle, type InitialSubtitle } from "./subtitle-import.ts";
import { summaryFreshness } from "./summaries.ts";
import { resolveTemplateRef } from "./summary-templates.ts";
import type { TaskControl } from "./tasks.ts";
import { restoreTrashed } from "./trash.ts";

export const IMPORT_ROUTE = "POST /api/contents/import";

/** Settings fields whose change alone is served by a new summary rather than a new pass. */
const SUMMARY_ONLY_FIELDS: ReadonlySet<string> = new Set([
  "templateRef",
  "outputLanguage",
  "modelRef",
  ...promptIdsOf("regenerate_summary").map((id) => `promptRefs.${id}`),
]);

/** Prompts frozen by `process_content` that none of its stages sends. */
const UNUSED_PROMPT_FIELDS: readonly string[] = ["promptRefs.highlight.default"];

/** Prompts whose change, like `autoProofread`'s, changes nothing a pass does to a Content that already has a primary. */
const PROOFREAD_PROMPT_FIELDS: readonly string[] = ["promptRefs.proofread.text", "promptRefs.proofread.audio"];

/**
 * Like `intentDifferences`, with frozen prompt versions compared prompt by prompt
 * (`promptRefs.<id>`). A request stored before prompts were frozen ran with whatever was in
 * effect then, so against it prompt versions are not compared at all.
 */
function requestDifferences(requestJson: string, otherJson: string, ignore: readonly string[]): string[] {
  const differences = intentDifferences(requestJson, otherJson, [...ignore, "promptRefs"]);
  const a = (JSON.parse(requestJson) as { promptRefs?: Record<string, PromptRef> }).promptRefs;
  const b = (JSON.parse(otherJson) as { promptRefs?: Record<string, PromptRef> }).promptRefs;
  if (a === undefined || b === undefined) {
    return differences;
  }
  const prompts = [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .filter((id) => canonicalJson(a[id] ?? null) !== canonicalJson(b[id] ?? null))
    .map((id) => `promptRefs.${id}`)
    .filter((field) => !ignore.includes(field));
  return [...differences, ...prompts].sort();
}

export interface ImportContentServiceOptions {
  repository: Repository;
  bus: TaskEventBus;
  control: Pick<TaskControl, "kick">;
  platforms: PlatformRegistry;
  /** The user's login for a platform, when there is one, and where a refused login is recorded. */
  credentials: {
    credentialFor(ownerUserId: string, platform: PlatformSourceAdapter["kind"]): PlatformCredential | undefined;
    markExpired(ownerUserId: string, platform: PlatformSourceAdapter["kind"]): void;
  };
  disk: DiskUsageProbe;
  settings: InstanceSettingsSource;
  /**
   * The instance's managed heavy-job governor: every collection listing and
   * part resolution takes a slot in the user's foreground group, whatever the platform.
   * Without it they run directly.
   */
  heavy?: Pick<FairSemaphore, "run">;
  /** The ASR providers' descriptors, for checking a speaker identification request against the chosen model; the shared presets by default. */
  asrDescriptors?: AsrDescriptorSource;
  /** Listed collections kept between a preview's pages and its import; a fresh one per service by default. */
  previews?: CollectionPreviewCache;
  /**
   * Metadata import checks read, kept briefly for the paste check, the import and the source
   * stage to share; the composition hands the same instance to the source stage. A fresh one
   * per service by default.
   */
  details?: PlatformDetailReuse;
  now?: () => number;
  newId?: () => string;
}

/**
 * One Content-to-be after URL recognition, part selection and collection expansion.
 * `direct` items were named by the request itself, `expanded` ones came from listing a
 * platform collection: only a direct item brings a Content back from the trash.
 */
interface ResolvedItem {
  origin: "direct" | "expanded";
  /** Whether the request named it first inside a collection; decides the ImportBatch's source type. */
  firstExpanded: boolean;
  source: ContentSource;
  title?: string;
  durationMs?: number;
  /** Every platform collection of the request that lists it, in request order. */
  platformCollections: string[];
  initialSubtitle?: InitialSubtitle;
  /** An existing Content's stored link the request offered to replace, and whether the new link was verified. */
  sourceUrlUpdate?: { contentId: string; sourceUrl: string; verified: boolean };
}

/** Links of a request whose import check refused them, by the error each one gets. */
interface CheckProblems {
  rejected: Array<{ code: "invalid_request.not_video" | "invalid_request.link_expired"; url: string }>;
  unverified: string[];
}

/** A platform collection the request expanded, with its whole listed order for placing new members. */
interface ExpandedCollection {
  kind: Platform;
  platformCollectionId: string;
  title: string;
  /** Video ids in the platform's order, as far as listed. */
  sequence: string[];
}

interface Recognized {
  adapter: PlatformSourceAdapter;
  auth: PlatformCredential | undefined;
  parsed: ParsedPlatformUrl;
}

/** Unfinished Tasks of these kinds mean importing the Content again reuses them. */
const PROCESSING_KINDS: ReadonlySet<string> = new Set(["process_content", "regenerate_summary"]);

function invalid(detail: string, message = `invalid ${detail}`): AmberError {
  return amberError("invalid_request", message, { params: { detail } });
}

/** A chosen collection entry the platform marks unavailable; a preview never offers it. */
function unavailableChosen(index: number): AmberError {
  return invalid(`items[${index}].entries`, "an entry is unavailable on the platform");
}

function previewStale(): AmberError {
  return amberError("conflict", "the collection preview expired or no longer lists a chosen entry", { code: "conflict.collection_preview_stale" });
}

/**
 * Choosing to transcribe while bringing one's own subtitle asks for two different first
 * transcripts; the whole batch is refused before anything goes online or is written, naming
 * every item that carries a subtitle.
 */
function refuseTranscriptionOverSubtitle(body: ImportRequest): void {
  if (body.settings.transcriptSource !== "asr") {
    return;
  }
  const paths = body.items.flatMap((item, index) => (item.initialSubtitle === undefined ? [] : [`items[${index}].initialSubtitle`]));
  if (paths.length > 0) {
    throw invalid(["settings.transcriptSource", ...paths].join(", "), "transcription was chosen while an initial subtitle was given");
  }
}

/** The request without the transcript-source choice, which only decides a Content's first transcript. */
function withoutTranscriptSource(requestJson: string): string {
  const { transcriptSource: _chosen, ...rest } = JSON.parse(requestJson) as ProcessContentRequest;
  return canonicalJson(rest);
}

function batchTooLarge(itemCount: number): AmberError {
  return amberError("invalid_request", "too many items in one import", {
    code: "invalid_request.batch_too_large",
    params: { limit: String(IMPORT_BATCH_MAX) },
    details: { itemCount, limit: IMPORT_BATCH_MAX },
  });
}

/** An initial subtitle given as text: UTF-8 by construction, format decided by content unless declared. */
function parseInitialSubtitle(item: ImportItem, index: number): InitialSubtitle | undefined {
  const given = item.initialSubtitle;
  if (given === undefined) {
    return undefined;
  }
  if (Buffer.byteLength(given.text, "utf8") > SUBTITLE_IMPORT_MAX_BYTES) {
    throw amberError("media_too_large", "initial subtitle is too large", { params: { limit: `${SUBTITLE_IMPORT_MAX_BYTES / BYTES_PER_MB} MB` } });
  }
  return prepareInitialSubtitle(given.text, {
    language: given.language,
    languageDetail: `items[${index}].initialSubtitle.language`,
    format: given.format,
    options: given.options,
  });
}

/**
 * The `regenerate_summary` request that carries a re-import's summary settings onto
 * `baseRevisionId`. Like one submitted directly, it freezes the speakers of that revision
 * when they are given to the model, and is otherwise exactly what it always was.
 */
function summaryRequestJson(scope: RepositoryScope, content: Content, requestJson: string, baseRevisionId: string): string {
  const request = JSON.parse(requestJson) as ProcessContentRequest;
  const promptRefs =
    request.promptRefs === undefined
      ? undefined
      : Object.fromEntries(promptIdsOf("regenerate_summary").flatMap((id) => (request.promptRefs?.[id] === undefined ? [] : [[id, request.promptRefs[id]]])));
  const summary: RegenerateSummaryRequest = {
    requestSchemaVersion: 1,
    kind: "regenerate_summary",
    ...(request.modelRef === undefined ? {} : { modelRef: request.modelRef }),
    ...(request.outputLanguage === undefined ? {} : { outputLanguage: request.outputLanguage }),
    ...(request.templateRef === undefined ? {} : { templateRef: request.templateRef }),
    ...(promptRefs === undefined ? {} : { promptRefs }),
    baseRevisionId,
    ...freezeSpeakerContext(
      scope,
      content.userId,
      { kind: "regenerate_summary", contentId: content.id, revisionId: baseRevisionId, promptRefs: promptRefs ?? {} },
      "transcript",
    ),
  };
  return canonicalJson(summary);
}

/**
 * `POST /api/contents/import` and `POST /api/contents/inspect` for platform links.
 * Everything that needs the network happens first — short-link expansion, part ids of
 * multi-part submissions, collection listings — and any failure there rejects the whole
 * batch before anything is written. Then one transaction creates the ImportBatch, the
 * Contents (with metadata known so far), any initial subtitles, Collections and Tasks.
 *
 * Re-importing an existing Content, by the first rule that holds: an unfinished
 * Task whose lane intersects is reused with the same intent and is a
 * `conflict.mutation_lane` otherwise; the latest `process_content` is reused when it
 * succeeded with the same intent and the Content has no primary yet; with a primary, the
 * same intent or a change of template, output language or model alone answers with the Task
 * that wrote a summary still standing for these settings, and becomes a `regenerate_summary`
 * when there is none; anything else is a new `process_content`. With a primary,
 * `autoProofread`, `asrModelRef` and `transcriptSource` take no part in either comparison, and
 * `transcriptSource` is dropped from the request altogether: it only decides how a Content
 * without a transcript gets its first one.
 * An idempotent replay answers what the first request did and never restores anything.
 *
 * A collection is listed whole (up to `COLLECTION_PREVIEW_ITEMS_MAX` entries) and resolved
 * entry by entry only where needed: one page at a time for a preview, the chosen entries for
 * an import. A preview's listing is cached so its later pages and its import do not list again.
 * New members of a platform collection take their place in the platform's order among the
 * members already there, whose own order never changes; Tasks are created in the order the
 * request names the entries.
 */
export class ImportContentService {
  private readonly options: ImportContentServiceOptions;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly previews: CollectionPreviewCache;
  private readonly details: PlatformDetailReuse;

  constructor(options: ImportContentServiceOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? monotonicFactory();
    this.previews = options.previews ?? new CollectionPreviewCache({ now: this.now });
    this.details = options.details ?? new PlatformDetailReuse({ now: this.now });
  }

  async import(
    principal: RequestPrincipal,
    body: ImportRequest,
    idempotencyKey?: string,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<IdempotentResult<ImportResponse>> {
    const owner = principal.userId;
    const context = { userId: owner, route: IMPORT_ROUTE, key: idempotencyKey, requestDigest: jsonRequestDigest(body) };
    // A replay answers even while new work is paused and without going online again.
    const replay = this.options.repository.withTransaction((scope) =>
      idempotencyKey === undefined ? undefined : scope.idempotency.get(owner, IMPORT_ROUTE, idempotencyKey),
    );
    let resolved: { items: ResolvedItem[]; collections: ExpandedCollection[] } = { items: [], collections: [] };
    if (replay === undefined) {
      refuseTranscriptionOverSubtitle(body);
      if (body.items.length > IMPORT_BATCH_MAX) {
        throw batchTooLarge(body.items.length);
      }
      const chosen = body.items.find((item) => (item.entries?.length ?? 0) > IMPORT_BATCH_MAX);
      if (chosen !== undefined) {
        throw batchTooLarge(chosen.entries?.length ?? 0);
      }
      const low = await diskLowError(this.options.disk, this.options.settings.effective());
      if (low !== undefined) {
        throw new AmberError(low, "disk below the low-water mark");
      }
      resolved = await this.resolveItems(owner, body, signal);
    }
    const result = transact(this.options.repository, this.options.bus, (scope, outbox) =>
      runIdempotent(scope, context, this.now(), () => this.create(scope, outbox, owner, body, resolved.items, resolved.collections)),
    );
    if (!result.replayed) {
      this.options.control.kick();
    }
    return result;
  }

  /** What `url` would import, for the new-content page's part, batch and collection prompts; creates nothing. */
  async inspect(principal: RequestPrincipal, request: InspectRequest, signal: AbortSignal = new AbortController().signal): Promise<InspectResponse> {
    const owner = principal.userId;
    const recognized = await this.recognize(owner, request.url, signal);
    const { adapter, auth, parsed } = recognized;
    if (parsed.platformContentId === undefined) {
      return this.inspectCollection(owner, request, recognized, signal);
    }
    if (adapter.precheck !== undefined) {
      return this.inspectChecked(owner, request, recognized, signal);
    }
    if (adapter.resolveParts === undefined) {
      return { kind: "single", canonicalUrl: parsed.canonicalUrl };
    }
    const resolveParts = adapter.resolveParts.bind(adapter);
    const platformContentId = parsed.platformContentId;
    const parts = await this.heavyJob(owner, signal, () => resolveParts({ platformContentId }, auth, signal));
    const chosen = parsed.partIndex === undefined ? undefined : parts.find((part) => part.index === parsed.partIndex);
    if (parsed.partIndex !== undefined && chosen === undefined) {
      throw invalid("url", "the submission has no such part");
    }
    if (chosen !== undefined || parts.length === 1) {
      const part = (chosen ?? parts[0]) as PlatformPart;
      const single: InspectResponse = { kind: "single", canonicalUrl: part.canonicalUrl, ...(part.title === "" ? {} : { title: part.title }) };
      if (!pastedSingleChecked(adapter)) {
        return single;
      }
      // Whether the library has it is known only by the part id, which takes asking the
      // platform anyway: the same answer names the collection too, for a single-part video.
      const source: ContentSource = { kind: adapter.kind, sourceUrl: part.canonicalUrl, platformContentId, platformPartId: part.platformPartId };
      const existing = this.options.repository.withTransaction((scope) => scope.contents.findByPlatformIdentity(owner, source));
      const related =
        parts.length === 1 ? await this.relatedCollection(owner, recognized, { platformContentId, platformPartId: part.platformPartId, sourceUrl: part.canonicalUrl }, signal) : undefined;
      return {
        ...single,
        ...(existing === undefined || existing.trashedAt !== undefined ? {} : { contentId: existing.id }),
        ...(related === undefined ? {} : { relatedCollection: relatedCollectionDto(related) }),
      };
    }
    return {
      kind: "multipart",
      canonicalUrl: parsed.canonicalUrl,
      parts: parts.map(({ platformPartId, index, title, durationMs }) => ({ platformPartId, index, title, durationMs })),
    };
  }

  /**
   * A single link of a platform that checks links before import: the Content it names when
   * that is in the library already (the platform is not asked), otherwise what the check found.
   * Where the platform can name the video's collection, a library answer says the collection
   * can be asked for, and a request with `discoverCollection` asks the platform for it.
   */
  private async inspectChecked(owner: string, request: InspectRequest, recognized: Recognized, signal: AbortSignal): Promise<InspectResponse> {
    const { adapter, parsed } = recognized;
    const source: ContentSource = { kind: adapter.kind, sourceUrl: parsed.canonicalUrl, platformContentId: parsed.platformContentId as string };
    const existing = this.options.repository.withTransaction((scope) => scope.contents.findByPlatformIdentity(owner, source));
    if (existing !== undefined && existing.trashedAt === undefined) {
      const library: InspectResponse = { kind: "single", canonicalUrl: parsed.canonicalUrl, contentId: existing.id };
      if (!findsRelatedCollection(adapter)) {
        return library;
      }
      if (request.discoverCollection !== true) {
        return { ...library, collectionCheck: "available" };
      }
      const related = await this.relatedCollection(owner, recognized, { platformContentId: source.platformContentId as string, sourceUrl: parsed.canonicalUrl }, signal);
      return related === undefined ? library : { ...library, relatedCollection: relatedCollectionDto(related) };
    }
    const check = await this.checkLink(owner, recognized, signal);
    if (check.result !== "video") {
      return { kind: "single", canonicalUrl: parsed.canonicalUrl, check };
    }
    const { title, durationMs } = check.metadata;
    const related = check.relatedCollection;
    return {
      kind: "single",
      canonicalUrl: parsed.canonicalUrl,
      title,
      check: { result: "video", title, durationMs: Math.max(0, Math.round(durationMs)) },
      ...(related === undefined ? {} : { relatedCollection: relatedCollectionDto(related) }),
    };
  }

  /**
   * The platform collection a pasted video belongs to: from what an import check of this link
   * read moments ago when there is that, otherwise asked of the platform. Only a hint beside
   * the library state, so a platform error leaves it out rather than failing the paste check.
   */
  private async relatedCollection(owner: string, recognized: Recognized, ref: PlatformContentRef, signal: AbortSignal): Promise<PlatformRelatedCollection | undefined> {
    const { adapter, auth } = recognized;
    const find = adapter.findRelatedCollection?.bind(adapter);
    if (find === undefined || !PLATFORM_CAPABILITIES[adapter.kind].relatedCollection) {
      return undefined;
    }
    const kept = this.details.find(owner, adapter.kind, ref);
    if (kept !== undefined) {
      return kept.relatedCollection;
    }
    try {
      return await this.heavyJob(owner, signal, () => find(ref, auth, signal));
    } catch (error) {
      if (signal.aborted || !(error instanceof AmberError)) {
        throw error;
      }
      return undefined;
    }
  }

  /**
   * The import check of a single link, answered from the metadata kept from a check moments
   * ago for this user and link when there is one; a `video` result is kept for the next step.
   */
  private async checkLink(owner: string, recognized: Recognized, signal: AbortSignal): Promise<PlatformImportCheck> {
    const { adapter, auth, parsed } = recognized;
    const ref: PlatformContentRef = { platformContentId: parsed.platformContentId as string, sourceUrl: parsed.canonicalUrl };
    const kept = this.details.find(owner, adapter.kind, ref);
    if (kept !== undefined) {
      return { result: "video", ...kept };
    }
    const precheck = adapter.precheck?.bind(adapter);
    if (precheck === undefined) {
      throw new TypeError("the adapter does not check links");
    }
    const check = await this.heavyJob(owner, signal, () => precheck(ref, auth, signal));
    if (check.result === "video") {
      this.details.remember(owner, adapter.kind, ref, check);
    }
    return check;
  }

  /**
   * Whether re-importing `existing` from this link replaces its stored link: only on platforms
   * whose links expire, only when the new link carries access parameters (their canonical
   * links keep nothing else in the query) and differs from the stored one, and only once the
   * new link is checked to open the same video. A check that cannot tell, refuses or fails
   * keeps the stored link; it never fails the import.
   */
  private async sourceUrlUpdate(owner: string, link: Recognized, existing: Content, signal: AbortSignal): Promise<ResolvedItem["sourceUrlUpdate"]> {
    const offered = link.parsed.canonicalUrl;
    if (!PLATFORM_CAPABILITIES[link.adapter.kind].linkMayExpire || new URL(offered).search === "" || offered === existing.source.sourceUrl) {
      return undefined;
    }
    let verified = false;
    try {
      verified = (await this.checkLink(owner, link, signal)).result === "video";
    } catch (error) {
      if (signal.aborted || !(error instanceof AmberError)) {
        throw error;
      }
    }
    return { contentId: existing.id, sourceUrl: offered, verified };
  }

  /**
   * One page of a collection preview. Without `previewId` the collection is listed again (a
   * retry never reuses a cached listing) and cached once its first page is resolved; with
   * it the cached listing serves the page, and one that is gone or not this user's is
   * `conflict.collection_preview_stale`. Each entry's state is read from the library as it
   * is now, against `collectionId` or else the local collection of this platform collection.
   */
  private async inspectCollection(owner: string, request: InspectRequest, recognized: Recognized, signal: AbortSignal): Promise<InspectResponse> {
    const { adapter, auth, parsed } = recognized;
    const platformCollectionId = parsed.platformCollectionId as string;
    const binding: CollectionPreviewBinding = { ownerUserId: owner, platform: adapter.kind, platformCollectionId, withLogin: auth !== undefined };
    if (request.collectionId !== undefined) {
      const collectionId = request.collectionId;
      // Checked before going online: comparing against another user's collection is not_found.
      if (this.options.repository.withTransaction((scope) => scope.collections.get(owner, collectionId)) === undefined) {
        throw amberError("not_found", "collection not found");
      }
    }
    let preview: Omit<CollectionPreview, "id" | "storedAt"> & { id?: string };
    if (request.previewId === undefined) {
      const listing = await this.heavyJob(owner, signal, () => adapter.listCollection(platformCollectionId, auth, signal, COLLECTION_PREVIEW_ITEMS_MAX));
      preview = { ...binding, ...listing, resolved: new Map() };
    } else {
      const cached = this.previews.find(request.previewId, binding);
      if (cached === undefined) {
        throw previewStale();
      }
      preview = cached;
    }
    const offset = request.offset ?? 0;
    if (offset > 0 && offset >= preview.entries.length) {
      throw invalid("offset", "the preview has no entries from this offset");
    }
    const page = preview.entries.slice(offset, offset + COLLECTION_PREVIEW_PAGE_SIZE);
    await this.resolveEntries(owner, adapter, auth, platformCollectionId, page, preview.resolved, signal);
    const previewId = preview.id ?? this.previews.store(preview).id;
    const nextOffset = offset + page.length;
    return this.options.repository.withTransaction((scope) => {
      const local =
        request.collectionId === undefined ? scope.collections.findByPlatformCollectionId(owner, platformCollectionId) : scope.collections.get(owner, request.collectionId);
      const members = new Set(local === undefined ? [] : scope.collections.listItems(owner, local.id).map((item) => item.contentId));
      return {
        kind: "collection" as const,
        canonicalUrl: parsed.canonicalUrl,
        title: preview.title,
        itemCount: preview.entries.length,
        items: page.map((entry) => previewItem(scope, owner, adapter.kind, entry, preview.resolved.get(entry.platformContentId) as PlatformCollectionItem, members)),
        previewId,
        ...(preview.totalCount === undefined ? {} : { totalCount: preview.totalCount }),
        ...(preview.truncated ? { truncated: true } : {}),
        offset,
        ...(nextOffset < preview.entries.length ? { nextOffset } : {}),
        ...(local === undefined ? {} : { localCollection: { id: local.id, name: local.name } }),
      };
    });
  }

  /** Resolves the entries `resolved` lacks, in one heavy job, into `resolved`; nothing goes online when it has them all. */
  private async resolveEntries(
    owner: string,
    adapter: PlatformSourceAdapter,
    auth: PlatformCredential | undefined,
    platformCollectionId: string,
    entries: readonly PlatformCollectionEntry[],
    resolved: Map<string, PlatformCollectionItem>,
    signal: AbortSignal,
  ): Promise<void> {
    const missing = entries.filter((entry) => !resolved.has(entry.platformContentId));
    if (missing.length === 0) {
      return;
    }
    const items = await this.heavyJob(owner, signal, () => adapter.resolveCollectionEntries(platformCollectionId, missing, auth, signal));
    missing.forEach((entry, index) => {
      const item = items[index];
      if (item === undefined || item.platformContentId !== entry.platformContentId) {
        throw new TypeError("the adapter resolved entries out of order");
      }
      resolved.set(entry.platformContentId, item);
    });
  }

  /**
   * Import parsing is the same kind of platform work as the pipeline's metadata steps, so it
   * counts against the same heavy-job capacity, in the user's foreground group.
   * Every adapter goes through it alike: the service never decides by platform.
   */
  private heavyJob<T>(owner: string, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    const heavy = this.options.heavy;
    return heavy === undefined ? work() : heavy.run({ key: `foreground:${owner}`, createdAt: this.now() }, signal, work);
  }

  /** The adapter for `url` and the owner's login, set to record a login the platform refuses. */
  private async recognize(owner: string, url: string, signal: AbortSignal): Promise<Recognized> {
    const { adapter, parsed } = await this.options.platforms.recognize(url, signal);
    const kind = adapter.kind;
    const auth = this.options.credentials.credentialFor(owner, kind);
    const credentials = this.options.credentials;
    return {
      adapter: auth === undefined ? adapter : expiringOnRefusal(adapter, () => credentials.markExpired(owner, kind)),
      auth,
      parsed,
    };
  }

  /**
   * Recognizes every link first (short links expanded), so a request that must confirm its
   * collections is refused before anything is listed; then resolves the links in order. The
   * same video named twice becomes one item in its first place, belonging to every platform
   * collection that listed it.
   */
  private async resolveItems(owner: string, body: ImportRequest, signal: AbortSignal): Promise<{ items: ResolvedItem[]; collections: ExpandedCollection[] }> {
    const { items } = body;
    const subtitles = items.map((item, index) => parseInitialSubtitle(item, index));
    const recognized: Recognized[] = [];
    for (const [index, item] of items.entries()) {
      const link = await this.recognize(owner, item.url, signal);
      if (link.parsed.platformContentId === undefined) {
        if (item.parts !== undefined || subtitles[index] !== undefined) {
          throw invalid(`items[${index}]`, "parts and initial subtitles apply to single videos only");
        }
        if (item.previewId !== undefined && item.entries === undefined) {
          throw invalid(`items[${index}].previewId`, "a preview id comes with the entries chosen from it");
        }
      } else if (item.entries !== undefined || item.previewId !== undefined) {
        throw invalid(`items[${index}].entries`, "entries apply to collection links only");
      }
      recognized.push(link);
    }
    if (body.confirmCollections === true) {
      const urls = items.filter((item, index) => recognized[index]?.parsed.platformContentId === undefined && item.entries === undefined).map((item) => item.url);
      if (urls.length > 0) {
        throw amberError("invalid_request", "choose the entries of every collection first", { code: "invalid_request.collection_choice_required", details: { urls } });
      }
    }

    const resolved: ResolvedItem[] = [];
    const collections = new Map<string, ExpandedCollection>();
    const seen = new Map<string, ResolvedItem>();
    const problems: CheckProblems = { rejected: [], unverified: [] };
    for (const [index, item] of items.entries()) {
      const link = recognized[index] as Recognized;
      let candidates: ResolvedItem[];
      if (link.parsed.platformContentId === undefined) {
        const expanded = await this.expandCollection(owner, link, item, index, signal);
        if (!collections.has(expanded.collection.platformCollectionId)) {
          collections.set(expanded.collection.platformCollectionId, expanded.collection);
        }
        candidates = expanded.items;
      } else {
        candidates = await this.resolveLink(owner, link, item, index, subtitles[index], problems, signal);
      }
      for (const candidate of candidates) {
        const key = platformContentKey(owner, candidate.source) as string;
        const first = seen.get(key);
        if (first === undefined) {
          seen.set(key, candidate);
          resolved.push(candidate);
          continue;
        }
        if (candidate.origin === "direct") {
          // Named on its own as well as inside a collection: the user asked for it directly.
          first.origin = "direct";
        }
        for (const platformCollectionId of candidate.platformCollections) {
          if (!first.platformCollections.includes(platformCollectionId)) {
            first.platformCollections.push(platformCollectionId);
          }
        }
      }
    }
    throwCheckProblems(problems);
    if (resolved.length > IMPORT_BATCH_MAX) {
      throw batchTooLarge(resolved.length);
    }
    return { items: resolved, collections: [...collections.values()] };
  }

  /**
   * The entries a collection link imports: every listed entry in the platform's order, or the
   * chosen `entries` in the order given. A collection over `IMPORT_BATCH_MAX` without a
   * choice is refused right after listing, before any entry is resolved. Chosen entries come
   * from the preview's cached listing while it is alive; otherwise the collection is listed
   * again and every chosen entry must still be in it.
   */
  private async expandCollection(
    owner: string,
    link: Recognized,
    item: ImportItem,
    index: number,
    signal: AbortSignal,
  ): Promise<{ items: ResolvedItem[]; collection: ExpandedCollection }> {
    const { adapter, auth, parsed } = link;
    const kind = adapter.kind;
    const platformCollectionId = parsed.platformCollectionId as string;
    const binding: CollectionPreviewBinding = { ownerUserId: owner, platform: kind, platformCollectionId, withLogin: auth !== undefined };
    const cached = item.previewId === undefined ? undefined : this.previews.find(item.previewId, binding);
    const listing =
      cached ?? (await this.heavyJob(owner, signal, () => adapter.listCollection(platformCollectionId, auth, signal, COLLECTION_PREVIEW_ITEMS_MAX)));
    const resolved = cached?.resolved ?? new Map<string, PlatformCollectionItem>();
    const listed = new Map(listing.entries.map((entry) => [entry.platformContentId, entry]));
    let chosen: PlatformCollectionEntry[];
    if (item.entries === undefined) {
      // Importing the whole collection skips its image posts: they can never become a Content.
      const importable = listing.entries.filter((entry) => entry.unavailable !== "not_video");
      const skipped = listing.entries.length - importable.length;
      const count = listing.truncated ? Math.max((listing.totalCount ?? 0) - skipped, importable.length + 1) : importable.length;
      if (count > IMPORT_BATCH_MAX) {
        throw batchTooLarge(count);
      }
      chosen = importable;
    } else {
      if (item.entries.some((id) => !listed.has(id))) {
        // A preview that expired may have listed what the collection no longer has.
        throw item.previewId !== undefined && cached === undefined ? previewStale() : invalid(`items[${index}].entries`, "an entry is not in the collection");
      }
      chosen = item.entries.map((id) => listed.get(id) as PlatformCollectionEntry);
      if (chosen.some((entry) => entry.unavailable !== undefined)) {
        throw unavailableChosen(index);
      }
    }
    await this.resolveEntries(owner, adapter, auth, platformCollectionId, chosen, resolved, signal);
    if (item.entries === undefined) {
      chosen = chosen.filter((entry) => resolved.get(entry.platformContentId)?.unavailable !== "not_video");
    }
    if (chosen.some((entry) => entry.unavailable === undefined && resolved.get(entry.platformContentId)?.unavailable !== undefined)) {
      // Found unavailable only by resolving it. Chosen: the preview showed it as not
      // selectable. Not chosen: the collection fails as a whole, as resolving one did before
      // entries could be marked unavailable; entries the listing itself marks keep going
      // through as they always have.
      throw item.entries === undefined ? amberError("source_unreachable", "an entry of the collection is unavailable on the platform") : unavailableChosen(index);
    }
    return {
      collection: { kind, platformCollectionId, title: listing.title, sequence: listing.entries.map((entry) => entry.platformContentId) },
      items: chosen.map((entry) => {
        const resolvedEntry = resolved.get(entry.platformContentId) as PlatformCollectionItem;
        return {
          origin: "expanded" as const,
          firstExpanded: true,
          source: {
            kind,
            sourceUrl: resolvedEntry.canonicalUrl,
            platformContentId: resolvedEntry.platformContentId,
            ...(resolvedEntry.platformPartId === undefined ? {} : { platformPartId: resolvedEntry.platformPartId }),
            platformCollectionId,
          },
          ...(resolvedEntry.title === undefined ? {} : { title: resolvedEntry.title }),
          ...(resolvedEntry.durationMs === undefined ? {} : { durationMs: resolvedEntry.durationMs }),
          platformCollections: [platformCollectionId],
        };
      }),
    };
  }

  private async resolveLink(
    owner: string,
    link: Recognized,
    item: ImportItem,
    index: number,
    initialSubtitle: InitialSubtitle | undefined,
    problems: CheckProblems,
    signal: AbortSignal,
  ): Promise<ResolvedItem[]> {
    const { adapter, auth, parsed } = link;
    const kind = adapter.kind;
    const platformContentId = parsed.platformContentId as string;
    if (adapter.resolveParts === undefined) {
      if (item.parts !== undefined) {
        throw invalid(`items[${index}].parts`, "this link has no parts to choose from");
      }
      const single: ResolvedItem = {
        origin: "direct",
        firstExpanded: false,
        source: { kind, sourceUrl: parsed.canonicalUrl, platformContentId },
        platformCollections: [],
        ...(initialSubtitle === undefined ? {} : { initialSubtitle }),
      };
      return adapter.precheck === undefined ? [single] : [await this.checkedItem(owner, link, item, single, problems, signal)];
    }
    const resolveParts = adapter.resolveParts.bind(adapter);
    const parts = await this.heavyJob(owner, signal, () => resolveParts({ platformContentId }, auth, signal));
    const chosen = this.chooseParts(parts, parsed.partIndex, item.parts, index);
    if (initialSubtitle !== undefined && chosen.length !== 1) {
      throw invalid(`items[${index}].initialSubtitle`, "an initial subtitle belongs to exactly one part");
    }
    const multipart = parts.length > 1;
    return chosen.map((part) => ({
      origin: "direct" as const,
      firstExpanded: false,
      source: { kind, sourceUrl: part.canonicalUrl, platformContentId, platformPartId: part.platformPartId },
      ...(multipart && part.title !== "" ? { title: part.title } : {}),
      ...(part.durationMs > 0 ? { durationMs: part.durationMs } : {}),
      platformCollections: [],
      ...(initialSubtitle === undefined ? {} : { initialSubtitle }),
    }));
  }

  /**
   * A single link of a platform that checks links before import. A Content already in the
   * library is not checked (only a new link offered for it is, to replace its stored link). A
   * new one goes ahead when the check finds a video, starting with the title and duration it
   * read; a refusal is recorded against the link, and so is a check that could not tell unless
   * the user chose to import it anyway, leaving the source stage to find out.
   */
  private async checkedItem(owner: string, link: Recognized, item: ImportItem, single: ResolvedItem, problems: CheckProblems, signal: AbortSignal): Promise<ResolvedItem> {
    const existing = this.options.repository.withTransaction((scope) => scope.contents.findByPlatformIdentity(owner, single.source));
    if (existing !== undefined) {
      const update = await this.sourceUrlUpdate(owner, link, existing, signal);
      return update === undefined ? single : { ...single, sourceUrlUpdate: update };
    }
    const check = await this.checkLink(owner, link, signal);
    if (check.result === "rejected") {
      problems.rejected.push({ code: check.reason === "not_video" ? "invalid_request.not_video" : "invalid_request.link_expired", url: item.url });
      return single;
    }
    if (check.result === "unverified") {
      if (item.acceptUnverified !== true) {
        problems.unverified.push(item.url);
      }
      return single;
    }
    const { title, durationMs } = check.metadata;
    return { ...single, ...(title === "" ? {} : { title }), ...(durationMs > 0 ? { durationMs: Math.round(durationMs) } : {}) };
  }

  /** `p=N` in the link picks one part; a multi-part submission without it needs an explicit choice. */
  private chooseParts(parts: readonly PlatformPart[], partIndex: number | undefined, choice: ImportItem["parts"], index: number): PlatformPart[] {
    if (partIndex !== undefined) {
      const part = parts.find((candidate) => candidate.index === partIndex);
      if (part === undefined) {
        throw invalid(`items[${index}].url`, "the submission has no such part");
      }
      return [part];
    }
    if (parts.length === 1) {
      return [...parts];
    }
    if (choice === undefined) {
      throw amberError("invalid_request", "choose which parts to import", {
        code: "invalid_request.multipart_choice_required",
        details: { parts: parts.map((part) => part.platformPartId) },
      });
    }
    if (choice === "first") {
      return [parts[0] as PlatformPart];
    }
    if (choice === "all") {
      return [...parts];
    }
    return choice.map((id) => {
      const part = parts.find((candidate) => candidate.platformPartId === id);
      if (part === undefined) {
        throw invalid(`items[${index}].parts`, "no such part id");
      }
      return part;
    });
  }

  private create(
    scope: RepositoryScope,
    outbox: Outbox,
    owner: string,
    body: ImportRequest,
    resolved: readonly ResolvedItem[],
    collections: readonly ExpandedCollection[],
  ) {
    const { settings } = body;
    if (settings.modelRef !== undefined && modelRefProblem(scope, owner, settings.modelRef) !== undefined) {
      throw amberError("invalid_request", "modelRef does not name an owned model", { params: { detail: "settings.modelRef" } });
    }
    const templateRef = resolveTemplateRef(scope, owner, settings.templateId, "settings.templateId");
    const asrModelRef = asrModelRefForSubmission(scope, owner, settings.asrModelRef, "settings.asrModelRef");
    // A platform item's duration is not known yet; the stage checks the actual audio.
    const diarization = diarizationForSubmission(scope, owner, settings.diarization, {
      asrModelRef,
      ...(this.options.asrDescriptors === undefined ? {} : { descriptorOf: this.options.asrDescriptors }),
    });
    const target = body.collection;
    if (target !== undefined && "id" in target && scope.collections.get(owner, target.id) === undefined) {
      throw amberError("not_found", "collection not found");
    }
    const now = this.now();
    const batchId = this.newId();
    const fromCollections = resolved.length > 0 && resolved.every((item) => item.firstExpanded);
    // Contents in the trash: a direct item restores its Content in this
    // transaction; one found by expanding a collection, or one whose retention has run out,
    // is left where it is and only reported.
    const skippedTrashedContentIds: string[] = [];
    const processed: ResolvedItem[] = [];
    for (const item of resolved) {
      const existing = scope.contents.findByPlatformIdentity(owner, item.source);
      if (existing?.trashedAt !== undefined && (item.origin === "expanded" || trashPurgeAt(existing.trashedAt) <= now)) {
        skippedTrashedContentIds.push(existing.id);
      } else {
        processed.push(item);
      }
    }
    scope.importBatches.insert({
      id: batchId,
      userId: owner,
      createdAt: now,
      sourceType: fromCollections ? "platform_collection" : "links",
      totalItems: processed.length,
    });
    const created: string[] = [batchId];
    const taskIds: string[] = [];
    const contentIds: string[] = [];
    const sourceUrlUpdates: NonNullable<ImportResponse["sourceUrlUpdates"]> = [];
    // Members each platform collection gains from this batch, in batch order.
    const joining = new Map<string, Array<{ contentId: string; platformContentId: string }>>();
    const targetMembers: string[] = [];

    let named: Collection | undefined;
    if (target !== undefined && "name" in target) {
      named = { id: this.newId(), userId: owner, name: target.name, createdAt: now, updatedAt: now };
      scope.collections.insert(named);
      scope.search.syncCollection(owner, named.id);
      created.push(named.id);
    }

    // Tasks are created in item order: one creation time and ascending ids, which is the order the scheduler admits them in.
    for (const item of processed) {
      const { content, task, createdIds } = this.createOrReuse(scope, outbox, owner, { ...frozen(settings, asrModelRef, diarization), templateRef }, batchId, item, now);
      created.push(...createdIds);
      contentIds.push(content.id);
      taskIds.push(task.id);
      const update = item.sourceUrlUpdate;
      if (update !== undefined && update.contentId === content.id) {
        // Written with the import itself; the stored link is not an edit of the Content, so `updatedAt` stays.
        const replaced = update.verified && scope.contents.setSourceUrl(owner, content.id, update.sourceUrl);
        sourceUrlUpdates.push({ contentId: content.id, result: replaced ? "updated" : "kept" });
      }
      for (const platformCollectionId of item.platformCollections) {
        const members = joining.get(platformCollectionId) ?? [];
        members.push({ contentId: content.id, platformContentId: item.source.platformContentId as string });
        joining.set(platformCollectionId, members);
      }
      targetMembers.push(content.id);
    }

    const collectionIds: string[] = [];
    for (const expanded of collections) {
      const members = joining.get(expanded.platformCollectionId);
      if (members === undefined) {
        continue;
      }
      let collection = scope.collections.findByPlatformCollectionId(owner, expanded.platformCollectionId);
      if (collection === undefined) {
        collection = { id: this.newId(), userId: owner, name: expanded.title, platformCollectionId: expanded.platformCollectionId, createdAt: now, updatedAt: now };
        scope.collections.insert(collection);
        scope.search.syncCollection(owner, collection.id);
        created.push(collection.id);
      }
      if (placeInPlatformOrder(scope, owner, collection.id, expanded, members, now)) {
        scope.collections.touch(owner, collection.id, now);
      }
      collectionIds.push(collection.id);
    }
    if (target !== undefined) {
      // The chosen collection takes the batch at its end; members a platform collection placed already stay where they are.
      const targetId = "id" in target ? target.id : (named as Collection).id;
      const items = scope.collections.listItems(owner, targetId);
      const present = new Set(items.map((item) => item.contentId));
      let position = items.reduce((max, item) => Math.max(max, item.position), -1);
      let joined = false;
      for (const contentId of targetMembers) {
        if (!present.has(contentId)) {
          present.add(contentId);
          scope.collections.addItem(owner, { id: this.newId(), collectionId: targetId, contentId, position: ++position, addedAt: now });
          joined = true;
        }
      }
      if (joined) scope.collections.touch(owner, targetId, now);
      if (!collectionIds.includes(targetId)) collectionIds.push(targetId);
    }
    return {
      status: 202,
      body: { importBatchId: batchId, taskIds, contentIds, skippedTrashedContentIds, collectionIds, ...(sourceUrlUpdates.length === 0 ? {} : { sourceUrlUpdates }) },
      resourceRefs: created,
    };
  }

  private createOrReuse(
    scope: RepositoryScope,
    outbox: Outbox,
    owner: string,
    settings: ImportRequest["settings"] & { templateRef: { id: string; version: number } },
    batchId: string,
    item: ResolvedItem,
    now: number,
  ): { content: Content; task: Task; createdIds: string[] } {
    const createdIds: string[] = [];
    const request: ProcessContentRequest = {
      requestSchemaVersion: 1,
      kind: "process_content",
      promptRefs: freezePromptRefs(scope, owner, "process_content"),
      ...(settings.modelRef === undefined ? {} : { modelRef: settings.modelRef }),
      ...(settings.asrModelRef === undefined ? {} : { asrModelRef: settings.asrModelRef }),
      ...(settings.outputLanguage === undefined ? {} : { outputLanguage: settings.outputLanguage }),
      autoProofread: settings.autoProofread,
      templateRef: settings.templateRef,
      ...(settings.diarization === undefined ? {} : { diarization: settings.diarization }),
      // The default (platform subtitles first) is stored as the field's absence.
      ...(settings.transcriptSource === "asr" ? { transcriptSource: "asr" as const } : {}),
    };
    const found = scope.contents.findByPlatformIdentity(owner, item.source);
    if (found !== undefined) {
      if (item.initialSubtitle !== undefined) {
        throw amberError("conflict", "an initial subtitle can only come with a new content; import it into the existing one instead");
      }
      if (found.trashedAt !== undefined) {
        restoreTrashed(scope, owner, found, now);
      }
      const { trashedAt: _restored, ...existing } = found;
      const reused = this.reuseOrDerive(scope, outbox, existing, canonicalJson(request), now);
      if (reused.created) {
        createdIds.push(reused.task.id);
      }
      return { content: existing, task: reused.task, createdIds };
    }

    const content: Content = {
      id: this.newId(),
      userId: owner,
      source: item.source,
      ...(item.title === undefined ? {} : { title: item.title }),
      ...(item.durationMs === undefined ? {} : { durationMs: item.durationMs }),
      importBatchId: batchId,
      processingStatus: "queued",
      createdAt: now,
      updatedAt: now,
    };
    scope.contents.insert(content);
    createdIds.push(content.id);
    if (item.initialSubtitle !== undefined) {
      const written = writeInitialSubtitle(scope, owner, { contentId: content.id, subtitle: item.initialSubtitle, newId: this.newId, now });
      request.initialSubtitleRevisionId = written.revisionId;
      createdIds.push(...written.createdIds);
    }
    scope.search.syncContent(owner, content.id);
    const task = createTask(scope, outbox, {
      task: { id: this.newId(), userId: owner, contentId: content.id, kind: "process_content", requestJson: canonicalJson(request), createdAt: now },
      sourceKind: content.source.kind,
      newId: this.newId,
    });
    createdIds.push(task.id);
    return { content, task, createdIds };
  }

  private reuseOrDerive(scope: RepositoryScope, outbox: Outbox, content: Content, submittedJson: string, now: number): { task: Task; created: boolean } {
    const tasks = scope.tasks.listByContent(content.userId, content.id);
    const unfinished = tasks
      .filter((task) => !isTerminalProjection(task.statusProjection))
      .map((task) => ({ task, keys: laneKeys(task, content.source.kind) }));
    const primary = content.primaryTranscriptRevisionId;
    // The transcript-source choice only decides a Content's first transcript: once there is a
    // primary it is dropped from the request, so choosing to transcribe then is the default.
    const requestJson = primary === undefined ? submittedJson : withoutTranscriptSource(submittedJson);
    const candidate = { id: "", kind: "process_content" as const, requestJson };
    // Built only where a summary Task is compared or created: freezing its speakers may refuse it.
    const summaryJson = (): string | undefined => (primary === undefined ? undefined : summaryRequestJson(scope, content, requestJson, primary));
    const blocking = laneConflict(laneKeys(candidate, content.source.kind), unfinished);
    if (blocking !== undefined) {
      // The same re-import submitted again while its derived summary Task still runs.
      const summary = blocking.kind === "regenerate_summary" ? summaryJson() : undefined;
      const sameSummary = summary !== undefined && sameIntent("regenerate_summary", summary, blocking);
      // Compared as submitted, so the same settings sent again while their Task runs reuse it,
      // even after that Task has produced the primary. With a primary the choice is no
      // difference on either side: a Task created after the primary never carries it.
      const sameProcessing =
        sameIntent(candidate.kind, submittedJson, blocking) ||
        (primary !== undefined && blocking.kind === candidate.kind && sameIntent(candidate.kind, requestJson, { kind: blocking.kind, requestJson: withoutTranscriptSource(blocking.requestJson) }));
      if (sameSummary || sameProcessing) {
        return { task: blocking, created: false };
      }
      throw mutationLaneError(blocking, "another unfinished task works on this content");
    }

    const latest = tasks.filter((task) => task.kind === "process_content").at(-1);
    // With a primary, none of these choices changes what the Task would do to the Content now.
    const ignore =
      primary === undefined ? UNUSED_PROMPT_FIELDS : ["autoProofread", "asrModelRef", "transcriptSource", ...PROOFREAD_PROMPT_FIELDS, ...UNUSED_PROMPT_FIELDS];
    const differences = latest === undefined ? undefined : requestDifferences(requestJson, latest.requestJson, ignore);
    const sameAsLatest = latest !== undefined && latest.statusProjection === "succeeded" && differences?.length === 0;
    if (sameAsLatest && primary === undefined) {
      return { task: latest, created: false };
    }
    const summaryOnly = primary !== undefined && differences !== undefined && differences.length > 0 && differences.every((field) => SUMMARY_ONLY_FIELDS.has(field));
    if (sameAsLatest || summaryOnly) {
      // The summary these settings would produce may stand already, whichever Task wrote it.
      const reusable = reusableSummaryTask(scope, content, JSON.parse(requestJson) as ProcessContentRequest);
      if (reusable !== undefined) {
        return { task: reusable, created: false };
      }
      const task = createTask(scope, outbox, {
        task: { id: this.newId(), userId: content.userId, contentId: content.id, kind: "regenerate_summary", requestJson: summaryJson() as string, createdAt: now },
        sourceKind: content.source.kind,
        newId: this.newId,
      });
      return { task, created: true };
    }
    const task = createTask(scope, outbox, {
      task: { id: this.newId(), userId: content.userId, contentId: content.id, kind: "process_content", requestJson, createdAt: now },
      sourceKind: content.source.kind,
      newId: this.newId,
    });
    return { task, created: true };
  }
}

/** The language a summary is written in for a request: the summary stage's own fallback when it names none. */
function summaryOutputLanguage(request: { outputLanguage?: string | undefined }): string {
  return request.outputLanguage ?? UI_LANGUAGE_DEFAULT;
}

function sameModel(a: ModelRef | undefined, b: ModelRef | undefined): boolean {
  return a !== undefined && b !== undefined && a.providerProfileId === b.providerProfileId && a.modelId === b.modelId;
}

/**
 * The Task whose summary stage wrote summary revision `revisionId`: revisions do not record a
 * Task, so a succeeded summary StageRun whose result names the revision is the only evidence.
 */
function producingTask(scope: RepositoryScope, content: Content, revisionId: string): Task | undefined {
  const tasks = scope.tasks.listByContent(content.userId, content.id).filter((task) => PROCESSING_KINDS.has(task.kind));
  return tasks.reverse().find((task) =>
    scope.stageRuns
      .listByTask(content.userId, task.id)
      .some((run) => run.stage === "summary" && run.status === "succeeded" && run.resultJson !== undefined && producedRevisionId(run.resultJson) === revisionId),
  );
}

function producedRevisionId(resultJson: string): string | undefined {
  const result = JSON.parse(resultJson) as { revisionId?: unknown } | null;
  return typeof result?.revisionId === "string" ? result.revisionId : undefined;
}

/**
 * The Task to answer a re-import with when the summary it asks for stands already: the
 * Content has a primary; the requested template's summary has a current revision; a succeeded
 * Task wrote that revision; the revision was made with the requested template version, model
 * (by reference: a Profile whose address changed since is the same model, as nothing is ever
 * recomputed on its own) and summary prompt versions, in the same output language; and it is
 * fresh by the summary freshness rules. Speakers take no part, as in freshness. Judged by the
 * current revision, so a summary the user switched back to an earlier revision counts as that
 * revision was made, and one written by a Task that later failed is not trusted.
 */
function reusableSummaryTask(scope: RepositoryScope, content: Content, request: ProcessContentRequest): Task | undefined {
  const owner = content.userId;
  const templateRef = request.templateRef;
  if (content.primaryTranscriptRevisionId === undefined || templateRef === undefined) {
    return undefined;
  }
  const currentId = scope.summaries.findArtifact(owner, content.id, templateRef.id)?.currentRevisionId;
  const current = currentId === undefined ? undefined : scope.summaries.getRevision(owner, currentId);
  if (current === undefined) {
    return undefined;
  }
  const producer = producingTask(scope, content, current.id);
  if (producer === undefined || producer.statusProjection !== "succeeded") {
    return undefined;
  }
  const { provenance } = current;
  if (provenance.promptRef?.id !== templateRef.id || provenance.promptRef.version !== templateRef.version) {
    return undefined;
  }
  if (!sameModel(provenance.modelRef, request.modelRef)) {
    return undefined;
  }
  const summaryPrompts = new Set<string>(promptIdsOf("regenerate_summary"));
  const promptsDiffer = (provenance.promptRefs ?? []).some((used) => {
    const asked = summaryPrompts.has(used.id) ? request.promptRefs?.[used.id] : undefined;
    return asked !== undefined && asked.version !== used.version;
  });
  if (promptsDiffer) {
    return undefined;
  }
  const producerRequest = JSON.parse(producer.requestJson) as { outputLanguage?: string };
  if (summaryOutputLanguage(producerRequest) !== summaryOutputLanguage(request)) {
    return undefined;
  }
  return summaryFreshness(scope, content, current).stale ? undefined : producer;
}

/** Whether the platform can name the collection a pasted single video belongs to. */
function findsRelatedCollection(adapter: PlatformSourceAdapter): boolean {
  return PLATFORM_CAPABILITIES[adapter.kind].relatedCollection && adapter.findRelatedCollection !== undefined;
}

/** Whether a pasted single link of the platform is answered with its library state. */
function pastedSingleChecked(adapter: PlatformSourceAdapter): boolean {
  const capabilities = PLATFORM_CAPABILITIES[adapter.kind];
  return capabilities.importCheck || capabilities.relatedCollection;
}

function relatedCollectionDto(related: PlatformRelatedCollection): NonNullable<InspectResponse["relatedCollection"]> {
  return {
    platformCollectionId: related.platformCollectionId,
    title: related.title,
    ...(related.itemCount === undefined ? {} : { itemCount: related.itemCount }),
    ...(related.index === undefined ? {} : { index: related.index }),
    canonicalUrl: related.canonicalUrl,
  };
}

/**
 * Refuses a request with links the import check refused: a link known not to work refuses it
 * first (the first such error, naming every link that has it), then links that could not be
 * verified and were not accepted anyway, all named at once so one confirmation covers them.
 */
function throwCheckProblems(problems: CheckProblems): void {
  const first = problems.rejected[0];
  if (first !== undefined) {
    const urls = problems.rejected.filter((problem) => problem.code === first.code).map((problem) => problem.url);
    throw amberError("invalid_request", "the import check refused a link", { code: first.code, details: { urls } });
  }
  if (problems.unverified.length > 0) {
    throw amberError("invalid_request", "the import check could not verify a link", { code: "invalid_request.link_unverified", details: { urls: problems.unverified } });
  }
}

/**
 * The import settings with the ASR model checked at submission (the requested one, else none)
 * and the speaker identification frozen (the requested one, else by the user's setting).
 */
function frozen(settings: ImportRequest["settings"], asrModelRef: AsrModelRef | undefined, diarization: DiarizationRequest): ImportRequest["settings"] {
  const { asrModelRef: _requested, diarization: _asked, ...rest } = settings;
  return { ...rest, ...(asrModelRef === undefined ? {} : { asrModelRef }), diarization };
}

/**
 * Adds `members` to a platform collection in the platform's order without moving anyone
 * already there: the platform's listed order, cut down to the members already present and
 * the batch's, merged into the present order by `mergeCollectionOrder`. Present members are
 * matched to the listing by their video id, so no member is ever removed for the platform no
 * longer listing it. Returns whether anything was added; nothing is rewritten otherwise.
 */
function placeInPlatformOrder(
  scope: RepositoryScope,
  owner: string,
  collectionId: string,
  expanded: ExpandedCollection,
  members: ReadonlyArray<{ contentId: string; platformContentId: string }>,
  now: number,
): boolean {
  const local = scope.collections.listItems(owner, collectionId).map((item) => item.contentId);
  const present = new Set(local);
  if (members.every((member) => present.has(member.contentId))) {
    return false;
  }
  // The batch's own Content first: another part of the same video already present keeps its place.
  const byVideo = new Map<string, string>();
  for (const member of members) {
    if (!byVideo.has(member.platformContentId)) byVideo.set(member.platformContentId, member.contentId);
  }
  for (const contentId of local) {
    const source = scope.contents.getIncludingTrashed(owner, contentId)?.source;
    if (source?.kind === expanded.kind && source.platformContentId !== undefined && !byVideo.has(source.platformContentId)) {
      byVideo.set(source.platformContentId, contentId);
    }
  }
  const order: string[] = [];
  const placed = new Set<string>();
  const place = (contentId: string | undefined) => {
    if (contentId !== undefined && !placed.has(contentId)) {
      placed.add(contentId);
      order.push(contentId);
    }
  };
  for (const platformContentId of expanded.sequence) place(byVideo.get(platformContentId));
  for (const member of members) place(member.contentId);
  scope.collections.renumber(owner, collectionId, mergeCollectionOrder(local, order), now);
  return true;
}

/**
 * One entry of a collection preview page as the library stands: the most binding state
 * first, then the existing Content it concerns. An entry the platform marks unavailable
 * shows no title, duration or cover of its own.
 */
function previewItem(
  scope: RepositoryScope,
  owner: string,
  kind: Platform,
  entry: PlatformCollectionEntry,
  item: PlatformCollectionItem,
  members: ReadonlySet<string>,
): NonNullable<InspectResponse["items"]>[number] {
  const unavailable = entry.unavailable ?? item.unavailable;
  const identity = {
    platformContentId: item.platformContentId,
    ...(item.platformPartId === undefined ? {} : { platformPartId: item.platformPartId }),
    canonicalUrl: item.canonicalUrl,
    index: entry.index,
    ...(item.partCount === undefined ? {} : { partCount: item.partCount }),
  };
  if (unavailable !== undefined) {
    return { ...identity, state: "unavailable", unavailableReason: unavailable };
  }
  const title = item.displayTitle ?? item.title;
  const shown = {
    ...identity,
    ...(title === undefined ? {} : { title }),
    ...(item.durationMs === undefined ? {} : { durationMs: item.durationMs }),
    ...(item.coverUrl === undefined ? {} : { coverUrl: item.coverUrl }),
  };
  const content = scope.contents.findByPlatformIdentity(owner, {
    kind,
    sourceUrl: item.canonicalUrl,
    platformContentId: item.platformContentId,
    ...(item.platformPartId === undefined ? {} : { platformPartId: item.platformPartId }),
  });
  if (content === undefined) {
    return { ...shown, state: "new" };
  }
  let state: CollectionEntryState;
  if (content.trashedAt !== undefined) {
    state = "trashed";
  } else if (members.has(content.id)) {
    state = "in_collection";
  } else if (scope.tasks.listByContent(owner, content.id).some((task) => PROCESSING_KINDS.has(task.kind) && !isTerminalProjection(task.statusProjection))) {
    state = "processing";
  } else {
    state = "in_library";
  }
  return { ...shown, state, contentId: content.id };
}
