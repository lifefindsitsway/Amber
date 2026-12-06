import type { ContentProcessingStatus, ContentSourceKind, NoteColor, NoteMark, Platform, PlatformAccountStatus, ProcessingStatus, TaskKind } from "../../shared/enums.ts";
import type { ModelPricing } from "../../shared/model-pricing.ts";
import type { ChapterEntry } from "../domain/platform-subtitle.ts";
import type {
  ChapterArtifact,
  ChapterRevision,
  CollectionSummaryArtifact,
  CollectionSummaryRevision,
  HighlightArtifact,
  HighlightRevision,
  PromptOverride,
  PromptOverrideVersion,
  RollupPartial,
  SummaryArtifact,
  SummaryRevision,
  SummaryTemplate,
  SummaryTemplateVersion,
  TranslationArtifact,
} from "../domain/artifact.ts";
import type { Collection, CollectionItem } from "../domain/collection.ts";
import type { Content, ContentSource, ImportBatch } from "../domain/content.ts";
import type { MediaAsset } from "../domain/media-asset.ts";
import type { Note } from "../domain/note.ts";
import type { ContentFigure } from "../domain/figure.ts";
import type { DanmakuItem } from "../../shared/dto/danmaku.ts";
import type { ContentSpeaker, SpeakerAvatar } from "../domain/speaker.ts";
import type { AsrProviderProfile, OtherModelProfile, PlatformAccount, ProviderProfile } from "../domain/provider-profile.ts";
import type { TokenUsageFeature } from "../../shared/enums.ts";
import type { TerminologyEntry, TerminologyScope, TerminologySet } from "../domain/terminology.ts";
import type { AsrJobOutcome, AsrUsage, TokenUsage } from "../domain/usage.ts";
import type { IdempotencyRecord, InstanceSettings, NetworkAllowlistEntry, PendingFileDelete, Session, UserSettings } from "../domain/runtime-support.ts";
import type { StageRun, Task, WorkUnit, WorkUnitResult } from "../domain/task.ts";
import type { ModelRefSnapshot, PromptRef } from "../domain/model-ref.ts";
import type { SpeakerContextSnapshot } from "../domain/speaker-context.ts";
import type { HistoryArtifactRef, ReferenceText, RevisionReference, TranscriptDraft, TranscriptRevision, TranscriptSegment } from "../domain/transcript.ts";
import type { ChatCompaction, ChatContextUsed, ChatMessage, ChatThread } from "../domain/chat.ts";
import type { User, UserCredential } from "../domain/user.ts";
import type { WebSearchProfile } from "../domain/web-search.ts";
import type { SecretEnvelopeStore } from "./secret-store.ts";

/**
 * Invariant: every persisted row traces back to one owner. Reads and writes of owned
 * data take the owner explicitly and never reach another user's rows; an id owned by
 * someone else behaves exactly like an unknown id. Only administration and the methods
 * marked instance-wide or unscoped cross owners.
 */
export interface UserRepository {
  get(userId: string): User | undefined;
  /** Every user, oldest first (`createdAt`, then `id`); administration only. */
  list(): User[];
  insert(user: User): void;
  /** Rewrites role, status, displayName and storageLimitGB. */
  update(user: User): void;
  /** Active administrators; server mode always keeps at least one, so removing or suspending the last is a conflict. */
  countActiveAdmins(): number;
  /**
   * Deletes everything the user owns: Contents, Collections, LLM, ASR and other-model
   * profiles, platform accounts, Secrets, terminology sets, custom summary templates, Tasks,
   * the login credential, sessions, settings and usage rows. Instance-level rows (the
   * network allowlist) only lose their actor reference. Callers first cancel the user's
   * unfinished Tasks and wait for their process trees, and queue the user's files for removal.
   */
  delete(userId: string): boolean;
  getCredential(userId: string): UserCredential | undefined;
  /** By the normalized username (trimmed, NFKC, ASCII lower case). */
  findCredentialByUsername(username: string): UserCredential | undefined;
  /** Inserts the user's credential or replaces it; usernames are unique. */
  putCredential(credential: UserCredential): void;
  /** True once any login credential exists, i.e. the server instance is initialized. */
  anyCredential(): boolean;
}

/**
 * Server-mode sessions. The cookie carries only a high-entropy opaque id and the database
 * stores its hash, so every lookup is by that hash.
 */
export interface SessionRepository {
  get(sessionIdHash: string): Session | undefined;
  insert(session: Session): void;
  /** Slides a live session: new `lastSeenAt` and `expiresAt`. */
  touch(sessionIdHash: string, lastSeenAt: number, expiresAt: number): void;
  /** Revokes one live session; false when it is unknown or already revoked. */
  revoke(sessionIdHash: string, revokedAt: number): boolean;
  /** Revokes the user's live sessions, optionally keeping one; returns the hashes revoked. */
  revokeAllOf(userId: string, revokedAt: number, options?: { except?: string }): string[];
  /** Deletes expired and revoked rows; returns how many. */
  deleteStale(now: number): number;
}

/**
 * The instance-level allowlist of exact origins (`scheme://host[:port]`) an administrator
 * lets outbound requests reach despite the private-address block; not owned by any user.
 */
export interface NetworkAllowlistRepository {
  /** By origin. */
  list(): NetworkAllowlistEntry[];
  /** Replaces the whole list. */
  replace(entries: readonly NetworkAllowlistEntry[]): void;
}

/**
 * Keyset position in a Content listing: pinned Contents first (latest pin first), then the
 * rest newest first by `(createdAt, id)`. `pinnedAt` is the pin of the last item seen, so
 * the next page knows whether it is still inside the pinned run.
 */
export interface ContentCursor {
  pinnedAt?: number;
  createdAt: number;
  id: string;
}

/**
 * Where a listing page starts: strictly after a keyset cursor, or `offset` rows into the
 * same order for the numbered pages of the list endpoints. Never both.
 */
export type ListPosition<C> = { limit: number; after?: C; offset?: never } | { limit: number; offset: number; after?: never };

export interface ContentListFilters {
  status?: ContentProcessingStatus;
  source?: ContentSourceKind;
  collectionId?: string;
  /** Only Contents that belong to no collection (the sidebar's "Recent" group). */
  uncollected?: boolean;
  importBatchId?: string;
  /** Only these Contents (deduplicated, at most `CONTENT_LIST_IDS_MAX`); the other filters still apply. */
  ids?: readonly string[];
}

export type ContentListQuery = ListPosition<ContentCursor> & ContentListFilters;

/** Keyset position in a trash listing: latest `trashedAt` first, then `id` descending. */
export interface TrashCursor {
  trashedAt: number;
  id: string;
}

/**
 * Contents of the owner. Every read but `getIncludingTrashed`, `findByPlatformIdentity` and
 * the `*Trashed` / `*Expired` methods sees only Contents outside the trash:
 * request paths read through them and so answer `not_found` for a trashed Content. Writes
 * by id do not look at the trash; their callers have checked visibility already.
 */
export interface ContentRepository {
  /** A Content outside the trash. */
  get(ownerUserId: string, contentId: string): Content | undefined;
  /** A Content whether or not it is in the trash: for the pipeline, write guards and the trash itself. */
  getIncludingTrashed(ownerUserId: string, contentId: string): Content | undefined;
  /** Most recently updated first. */
  list(ownerUserId: string): Content[];
  /** Pinned first, then newest first by `(createdAt, id)`; every filter is optional. */
  page(ownerUserId: string, query: ContentListQuery): Content[];
  /** How many Contents `page` would list in total under the same filters. */
  count(ownerUserId: string, filters: ContentListFilters): number;
  /** Moves a Content outside the trash into it; `updatedAt` is left alone. */
  trash(ownerUserId: string, contentId: string, trashedAt: number): void;
  /** Takes a trashed Content out of the trash; `updatedAt` is left alone. */
  restore(ownerUserId: string, contentId: string): void;
  /** The owner's trash, latest `trashedAt` first, from `position`. */
  listTrashed(ownerUserId: string, position: ListPosition<TrashCursor>): Content[];
  countTrashed(ownerUserId: string): number;
  /** Every id in the owner's trash, latest `trashedAt` first. */
  listTrashedIds(ownerUserId: string): string[];
  /**
   * Instance-wide, for the sweep only: trashed Contents of every user with `trashedAt` at or
   * before `cutoff`, oldest first, strictly after `after` in that order when given. Never
   * used to answer a request.
   */
  listExpired(cutoff: number, limit: number, after?: TrashCursor): Array<{ userId: string; id: string; trashedAt: number }>;
  /** Instance-wide, for the sweep timer: the earliest `trashedAt` later than `after`. */
  earliestTrashedAfter(after: number): number | undefined;
  /** The user's own title; `undefined` restores the platform's or file's. */
  setCustomTitle(ownerUserId: string, contentId: string, title: string | undefined, updatedAt: number): void;
  /** Pins (a time) or unpins (`undefined`); deliberately leaves `updatedAt` alone, a pin is not an edit. */
  setPinned(ownerUserId: string, contentId: string, pinnedAt: number | undefined): void;
  /**
   * Lookup by the canonical platform identity `(platform, platformContentId, platformPartId)`
   * within the owner, trashed Contents included (the identity stays taken); local sources
   * never match.
   */
  findByPlatformIdentity(ownerUserId: string, source: ContentSource): Content | undefined;
  insert(content: Content): void;
  /**
   * Rewrites the processing-status projection, which mirrors the Content's latest
   * `process_content` Task; derived Tasks such as re-proofreading or translation never set it.
   */
  setProcessingStatus(ownerUserId: string, contentId: string, status: ProcessingStatus, updatedAt: number): void;
  /** Fills metadata learned by probing or fetching; only the given fields change. */
  setMetadata(
    ownerUserId: string,
    contentId: string,
    metadata: Partial<Pick<Content, "title" | "durationMs" | "coverUrl" | "publishedAt" | "rawLanguage"> & Pick<Content["source"], "channelId" | "channelTitle">>,
    updatedAt: number,
  ): void;
  /**
   * Writes the three description columns only — never `updated_at` — when the Content is the owner's, not in the trash, and `checkedAt` is newer than what is stored (or nothing is stored, or the stored time lies in the future of `now`, i.e. the clock was set back). Returns whether it wrote.
   * `description: null` clears the text and the truncated flag (the platform said there is none).
   */
  setDescription(ownerUserId: string, contentId: string, value: { description: string | null; truncated: boolean; checkedAt: number }, now: number): boolean;
  /**
   * Replaces the stored source link (an expiring link refreshed by a verified one) and nothing
   * else — never `updated_at`, since the Content itself did not change. Returns whether it wrote.
   */
  setSourceUrl(ownerUserId: string, contentId: string, sourceUrl: string): boolean;
  /** Points the Content at one of its own revisions; `undefined` clears the pointer. */
  setPrimaryTranscript(ownerUserId: string, contentId: string, revisionId: string | undefined, updatedAt: number): void;
  /**
   * Permanent deletion: removes the Tasks targeting the Content with their stage runs, work
   * units and results, every transcript revision, the draft, reference texts, all artifacts
   * and revisions, rollup partials, the chat thread, notes, content-scoped terminology and
   * media asset rows. Usage rows stay with their Content, Task and artifact references
   * cleared. Callers first refuse deletion while a Task is unfinished, and queue the files
   * for removal in the same transaction.
   */
  delete(ownerUserId: string, contentId: string): boolean;
}

export interface CollectionRepository {
  get(ownerUserId: string, collectionId: string): Collection | undefined;
  list(ownerUserId: string): Collection[];
  insert(collection: Collection): void;
  /** The owner's Collection created for a platform collection or playlist, if any. */
  findByPlatformCollectionId(ownerUserId: string, platformCollectionId: string): Collection | undefined;
  /** Both the collection and the content must belong to `ownerUserId`. */
  addItem(ownerUserId: string, item: CollectionItem): void;
  /**
   * Every item, trashed members included, ordered by `position`. Only for writes that must
   * see every slot (adding a member, reordering, touching, import enrolment) and the trash
   * checks; anything shown or summarised reads `listVisibleItems`.
   */
  listItems(ownerUserId: string, collectionId: string): CollectionItem[];
  /** The items whose Content is outside the trash, ordered by `position`. */
  listVisibleItems(ownerUserId: string, collectionId: string): CollectionItem[];
  /** Only the given fields change; `description: undefined` inside `patch` clears it. */
  update(ownerUserId: string, collectionId: string, patch: { name?: string; description?: string | undefined }): void;
  /** An item of one of the owner's collections. */
  getItem(ownerUserId: string, itemId: string): CollectionItem | undefined;
  findItem(ownerUserId: string, collectionId: string, contentId: string): CollectionItem | undefined;
  removeItem(ownerUserId: string, collectionId: string, itemId: string): boolean;
  /**
   * Puts the named items into the order of `itemIds` within the positions they hold now:
   * the smallest of those positions goes to the first id, and so on. Items not named keep
   * theirs, so a trashed member returns to its old slot when restored.
   */
  reorder(ownerUserId: string, collectionId: string, itemIds: readonly string[]): void;
  /**
   * Gives every item of the collection (trashed members included) a fresh position following
   * `contentIds`, which must name each member exactly once, and adds the members it names
   * that are not in the collection yet. A content pack import computes the order from the
   * members as they are inside the same transaction, so concurrent edits are never lost.
   */
  renumber(ownerUserId: string, collectionId: string, contentIds: readonly string[], addedAt: number): void;
  /**
   * Sets the collection's `updatedAt` to `at`, in the transaction of the change that warrants
   * it: creation, a new name or description, members added or removed, a member entering or
   * leaving the trash, reordering, a new collection summary. A member's own processing or
   * renaming does not count.
   */
  touch(ownerUserId: string, collectionId: string, at: number): void;
  /** Marks every collection holding `contentId` changed: when it enters or leaves the trash, and before its purge removes its items. */
  touchByContent(ownerUserId: string, contentId: string, at: number): void;
  /**
   * Deletes the collection with its items, its collection summary, collection-scoped
   * terminology and the Tasks targeting it. Member Contents stay; usage rows stay with their
   * Task references cleared. Callers first refuse deletion while a Task is unfinished.
   */
  delete(ownerUserId: string, collectionId: string): boolean;
  /**
   * The owner's collections each Content belongs to, oldest membership first; Contents in
   * no collection map to an empty list.
   */
  membershipsOf(ownerUserId: string, contentIds: readonly string[]): Map<string, Array<{ id: string; name: string; itemId: string }>>;
}

export interface MediaAssetRepository {
  get(ownerUserId: string, assetId: string): MediaAsset | undefined;
  listByContent(ownerUserId: string, contentId: string): MediaAsset[];
  /** The Task-scoped assets (`extracted_audio` / `temporary`) of one Task, oldest first. */
  listByTask(ownerUserId: string, taskId: string): MediaAsset[];
  /** Assets of `ownerUserId` with this content hash, oldest first; used for the duplicate-file hint. */
  findByFingerprint(ownerUserId: string, fingerprint: string): MediaAsset[];
  /** The owner's `available` `platform_cache` assets, oldest first: the order cache eviction follows. */
  listAvailableCaches(ownerUserId: string): MediaAsset[];
  /**
   * Every user's `available` `platform_cache` assets, oldest first. An instance-level
   * operation: the cache root is one directory shared by all users, and moving it is an
   * administrator's action on the whole cache. Used only by the cache root
   * service, never on behalf of one user.
   */
  listAvailableCachesUnscoped(): MediaAsset[];
  /**
   * Every user's `platform_cache` assets stored at `storageRef`, in any availability. An
   * instance-level read like the one above: the start-up sweep decides from them whether a
   * file in the shared cache directory is Amber's leftover or a file it knows nothing about.
   */
  listCachesByStorageRefUnscoped(storageRef: string): MediaAsset[];
  /** Every `platform_cache` asset of the owner in any availability, oldest first: the files to clean up when the user is deleted. */
  listCachesOfUser(ownerUserId: string): MediaAsset[];
  /** `available` `temporary` assets of the owner's `burn` Tasks, the burn products not yet saved out, oldest first. */
  listBurnOutputs(ownerUserId: string): MediaAsset[];
  insert(asset: MediaAsset): void;
  /** Rewrites the mutable fields: storage location, MIME type, size, duration, quality and whether it was verified, fingerprint, availability. */
  update(ownerUserId: string, asset: MediaAsset): void;
  delete(ownerUserId: string, assetId: string): boolean;
}

/** Outcome of a versioned draft write: the stored draft, or the version actually stored (`null`: none). */
export type DraftWrite = { written: TranscriptDraft } | { currentVersion: number | null };
/** Outcome of a draft deletion: whether a row went, or the version that blocked it. */
export type DraftDelete = { deleted: boolean } | { currentVersion: number };

export interface TranscriptRepository {
  /**
   * Commits a revision with its segments and lineage. Invariant: a committed revision and
   * its segments are immutable, and every segment has valid timing. Throws unless the
   * Content is the owner's, `checkTranscriptInvariants` finds nothing and every source
   * segment belongs to the parent revision.
   */
  insertRevision(ownerUserId: string, revision: TranscriptRevision, segments: readonly TranscriptSegment[]): void;
  getRevision(ownerUserId: string, revisionId: string): TranscriptRevision | undefined;
  /** Oldest first. */
  listRevisions(ownerUserId: string, contentId: string): TranscriptRevision[];
  /**
   * Ordered by `ordinal`; with a page, at most `limit` segments whose ordinal is greater
   * than `afterOrdinal` (keyset paging).
   */
  listSegments(ownerUserId: string, revisionId: string, page?: { afterOrdinal?: number; limit: number }): TranscriptSegment[];
  /** A segment by its globally unique id, when its revision belongs to the owner. */
  getSegment(ownerUserId: string, segmentId: string): TranscriptSegment | undefined;
  /**
   * The Content's transcript draft when `targetLanguage` is undefined, otherwise the draft of
   * that translation language; at most one of each.
   */
  getDraft(ownerUserId: string, contentId: string, targetLanguage?: string): TranscriptDraft | undefined;
  /** Every draft of the Content: the transcript draft and each translation language's. */
  listDrafts(ownerUserId: string, contentId: string): TranscriptDraft[];
  /**
   * Inserts the draft named by its Content and `targetLanguage`, or replaces it whole, only
   * when the stored version is `expectedVersion` (`null`: there must be no such draft yet).
   * The written draft gets `expectedVersion + 1` (1 when new), whatever `draft.version` says.
   * On a mismatch nothing is written and the stored version (`null` when there is none) comes
   * back, so a late save never revives a discarded or committed draft. Its base revision must
   * belong to the same Content.
   */
  putDraft(ownerUserId: string, draft: TranscriptDraft, expectedVersion: number | null): DraftWrite;
  /**
   * Deletes the draft named by `contentId` and `targetLanguage`. With `expectedVersion`, only
   * when the stored version equals it; without, unconditionally.
   */
  deleteDraft(ownerUserId: string, contentId: string, targetLanguage: string | undefined, expectedVersion?: number): DraftDelete;
  /**
   * Removes one revision with its sentences, their lineage rows and its archive mark. The
   * caller has checked that nothing references it any more and deletes children first; a
   * remaining reference fails the statement.
   */
  deleteRevision(ownerUserId: string, revisionId: string): boolean;
  /** The Content's archived revisions with the time each was archived. */
  listArchived(ownerUserId: string, contentId: string): Array<{ revisionId: string; archivedAt: number }>;
  /** Archives the revision at `archivedAt`, or restores it when `archivedAt` is undefined; idempotent either way. */
  setArchived(ownerUserId: string, revisionId: string, archivedAt: number | undefined): void;
}

/** A change to a speaker: `null` clears the name or the photo; absent fields stay. */
export interface SpeakerPatch {
  name?: string | null;
  /** When the name was confirmed; `null` withdraws the confirmation. */
  nameConfirmedAt?: number | null;
  colorIndex?: number;
  avatar?: SpeakerAvatar | null;
}

/**
 * The speakers of the owner's Contents. Invariant: a speaker id is unique within its Content
 * only, so every call names the Content; `ordinal` is unique within the Content and given in
 * the same transaction as `MAX(ordinal) + 1`. A speaker is deleted on its own only while
 * nothing references it (see `referencedAmong`); otherwise it goes with its Content. Names
 * arrive normalized and photos checked; the repository stores them.
 */
export interface SpeakerRepository {
  /** In `ordinal` order. */
  list(ownerUserId: string, contentId: string): ContentSpeaker[];
  get(ownerUserId: string, contentId: string, speakerId: string): ContentSpeaker | undefined;
  /**
   * Adds speakers in the given order; a speaker without `ordinal` takes the next one after
   * every ordinal of the Content (those added earlier in the same call included), and one
   * without `colorIndex` gets `defaultSpeakerColorIndex(ordinal)`. Throws unless the Content
   * is the owner's, every id is new to it and every explicit ordinal is free. The caller
   * enforces `SPEAKERS_PER_CONTENT_MAX`.
   */
  insert(
    ownerUserId: string,
    contentId: string,
    speakers: ReadonlyArray<{ id: string; name?: string; nameConfirmedAt?: number; colorIndex?: number; ordinal?: number; origin?: { contentId: string; speakerId: string } }>,
    now: number,
  ): ContentSpeaker[];
  /** Applies the patch; a new photo raises the photo version. `undefined` when there is no such speaker. */
  update(ownerUserId: string, contentId: string, speakerId: string, patch: SpeakerPatch, now: number): ContentSpeaker | undefined;
  /** The stored photo with its version, when the speaker has one. */
  getAvatar(ownerUserId: string, contentId: string, speakerId: string): (SpeakerAvatar & { version: number }) | undefined;
  /** How many speakers the Content has. */
  count(ownerUserId: string, contentId: string): number;
  /** Ids named by a sentence of an unarchived revision of the Content or by its transcript draft. */
  usedIds(ownerUserId: string, contentId: string): Set<string>;
  /**
   * Ids named only by comparison transcriptions: by a sentence of at least one `asr` revision
   * marked for comparison that is not the primary, and by no other revision (archived ones
   * included) and no draft. Such speakers are left out of rosters, pickers and suggestions.
   */
  comparisonOnlyIds(ownerUserId: string, contentId: string): Set<string>;
  /**
   * Ids named by a sentence of any revision of the Content (archived and comparison ones
   * included) or by any of its drafts (transcript and translation), answered for every speaker
   * of the Content in one query. The same definition as `referencedAmong`.
   */
  referencedIds(ownerUserId: string, contentId: string): Set<string>;
  /** Those of `speakerIds` still named by a sentence of any revision of the Content, or by any of its drafts. */
  referencedAmong(ownerUserId: string, contentId: string, speakerIds: readonly string[]): Set<string>;
  /** Deletes the given speakers of the Content; the caller makes sure nothing names them. Returns how many went. */
  delete(ownerUserId: string, contentId: string, speakerIds: readonly string[]): number;
  /**
   * Named speakers of the owner's Contents other than `excludeContentId` whose name contains
   * `query` (case-insensitive; every named one when blank), most recently changed first, at
   * most `limit`, with the title of their Content. Speakers named only by comparison
   * transcriptions (see `comparisonOnlyIds`) are left out.
   */
  suggestions(ownerUserId: string, query: string, excludeContentId: string | undefined, limit: number): Array<ContentSpeaker & { contentTitle?: string }>;
}

/**
 * Which transcript revisions the user has reviewed for who said each sentence. The mark
 * belongs to one revision and is never inherited by reading another; it goes with the
 * revision, its Content or its owner.
 */
export interface SpeakerConfirmationRepository {
  /** When the revision's speakers were confirmed; `undefined` = not reviewed (or not the owner's). */
  confirmedAt(ownerUserId: string, revisionId: string): number | undefined;
  /** The confirmed ones among `revisionIds`, with the time each was confirmed. */
  confirmedAmong(ownerUserId: string, revisionIds: readonly string[]): Map<string, number>;
  /**
   * Confirms the revision at `confirmedAt`, or withdraws the mark when it is `undefined`;
   * idempotent either way. Throws unless the revision belongs to the owner's Content.
   */
  set(ownerUserId: string, contentId: string, revisionId: string, confirmedAt: number | undefined): void;
}

/**
 * Reads the rows that point at a Content's transcript revisions, so a revision is deleted
 * only when nothing would be left dangling.
 */
export interface RevisionReferenceRepository {
  /**
   * Every child revision, the draft, notes, highlights, chat messages and compactions,
   * summaries, rollup partials, chapters, the owner's collection summaries and the owner's
   * unfinished Tasks that reach a revision of the Content. An unfinished Task of the Content
   * itself reaches all of its revisions, since its stages may read the primary as their base
   * at run time. Rows that reach none of its revisions may or may not be included. A
   * summary's rolling partials count as part of that summary; a summary, chapter or highlight
   * revision that only history holds comes as a `history` reference naming it.
   */
  listReferences(ownerUserId: string, contentId: string): RevisionReference[];
  /**
   * Deletes an artifact revision of the owner's that only history holds (its rolling partials
   * go with a summary). Refuses, with an `internal` error, one that is current or that
   * something builds on: callers only pass what `listReferences` named as history.
   */
  deleteHistoryArtifact(ownerUserId: string, artifact: HistoryArtifactRef): void;
  /**
   * The owner's artifact revision as a history reference when only history holds it: not
   * current and nothing built on it. `undefined` for one that is current, that something
   * builds on, or that is not the owner's.
   */
  historyArtifact(ownerUserId: string, kind: HistoryArtifactRef["kind"], revisionId: string): HistoryArtifactRef | undefined;
}

export interface ImportBatchRepository {
  get(ownerUserId: string, batchId: string): ImportBatch | undefined;
  insert(batch: ImportBatch): void;
}

/** Position in the newest-first task listing. */
export interface TaskCursor {
  createdAt: number;
  id: string;
}

export interface TaskRepository {
  get(ownerUserId: string, taskId: string): Task | undefined;
  /**
   * Newest first (`createdAt`, then `id`), strictly after `after` when given; optionally
   * only unfinished or only finished Tasks, only those targeting one Content or Collection, and
   * only one kind.
   * Tasks of a trashed Content are never listed.
   */
  list(
    ownerUserId: string,
    options: { limit: number; after?: TaskCursor; unfinished?: boolean; finished?: boolean; history?: boolean; contentId?: string; collectionId?: string; kind?: TaskKind },
  ): Task[];
  /**
   * Hides the owner's finished, not yet hidden Tasks among `taskIds` from the task panel's
   * history, marking them with `batchId`; ids of other users, unfinished or already hidden
   * Tasks are skipped silently. Returns how many rows changed.
   */
  hideHistory(ownerUserId: string, taskIds: readonly string[], batchId: string, hiddenAt: number): number;
  /** Hides every Task `list({ history: true })` would show, marking them with `batchId`; returns how many. */
  clearHistory(ownerUserId: string, batchId: string, hiddenAt: number): number;
  /** Shows again exactly the owner's Tasks hidden by `batchId`; returns how many. */
  restoreHistory(ownerUserId: string, batchId: string): number;
  /** Every Task targeting the Content, oldest first. */
  listByContent(ownerUserId: string, contentId: string): Task[];
  /** Every Task targeting the Collection, oldest first. */
  listByCollection(ownerUserId: string, collectionId: string): Task[];
  /**
   * The scheduler's queue: unfinished Tasks of every user in FIFO order (`createdAt`, `id`).
   * Only the in-process scheduler reads across owners; it never exposes the result.
   */
  listUnfinished(): Task[];
  /** The owner's unfinished Tasks in FIFO order (`createdAt`, `id`). */
  listUnfinishedOf(ownerUserId: string): Task[];
  /**
   * A Task by id alone, for start-up file sweeping where only a `tmp/tasks/<taskId>/`
   * directory name is known. Never used to answer a request.
   */
  getUnscoped(taskId: string): Task | undefined;
  insert(task: Task): void;
  /**
   * `finishedAt` is set for terminal projections and cleared otherwise; clearing it also shows
   * the Task in the history again (a restarted Task is no longer a removed history entry).
   */
  setProjection(ownerUserId: string, taskId: string, status: ProcessingStatus, finishedAt: number | undefined): void;
}

export interface StageRunRepository {
  /** Every attempt of every stage, in insertion order. */
  listByTask(ownerUserId: string, taskId: string): StageRun[];
  insert(ownerUserId: string, run: StageRun): void;
  /** Rewrites the mutable fields; `inputJson` can only be set while still absent. */
  update(ownerUserId: string, run: StageRun): void;
}

export interface WorkUnitRepository {
  get(ownerUserId: string, workUnitId: string): WorkUnit | undefined;
  listByStageRun(ownerUserId: string, stageRunId: string): WorkUnit[];
  listByTask(ownerUserId: string, taskId: string): WorkUnit[];
  insert(ownerUserId: string, unit: WorkUnit): void;
  update(ownerUserId: string, unit: WorkUnit): void;
  getResult(ownerUserId: string, workUnitId: string): WorkUnitResult | undefined;
  /**
   * Written in the same transaction as the unit's `succeeded` state: a DB-only unit counts as
   * done only when both exist and the payload digest equals `outputDigest`.
   */
  putResult(ownerUserId: string, result: WorkUnitResult): void;
}

export interface IdempotencyRepository {
  get(ownerUserId: string, route: string, key: string): IdempotencyRecord | undefined;
  insert(record: IdempotencyRecord): void;
  /**
   * Drops the owner's records whose created resources or response name one of the revisions,
   * so a replay of the key runs the request again instead of returning a deleted id.
   */
  deleteReferencingRevisions(ownerUserId: string, revisionIds: readonly string[]): number;
  /**
   * Repoints the owner's records that created or name any of `fromIds` to `toId` (a chat
   * retry replaced those answers): a replay of the original key then returns the answer that
   * is in effect now. Returns how many records changed.
   */
  rebindResourceRefs(ownerUserId: string, fromIds: readonly string[], toId: string): number;
}

/** The single instance-level settings row; not owned by any user. */
export interface InstanceSettingsRepository {
  get(): InstanceSettings | undefined;
  /** Insert or replace the single row. */
  put(settings: InstanceSettings): void;
}

/** One preferences row per user. */
export interface UserSettingsRepository {
  get(ownerUserId: string): UserSettings | undefined;
  /** Insert or replace the owner's row. */
  put(settings: UserSettings): void;
  /**
   * Clears the chat and default model references that point at the Profile; with
   * `keepModelIds`, only those naming a model outside that list.
   */
  clearModelRefs(ownerUserId: string, providerProfileId: string, keepModelIds?: readonly string[]): void;
  /**
   * Clears the default ASR model reference when it points at the profile; with
   * `keepModelIds`, only when it names a model outside that list.
   */
  clearAsrModelRefs(ownerUserId: string, asrProfileId: string, keepModelIds?: readonly string[]): void;
  /** Clears the default template reference when it names this template. */
  clearDefaultTemplate(ownerUserId: string, templateId: string): void;
}

/** LLM endpoint profiles with their models; `models` keeps the order the user gave. */
export interface ProviderProfileRepository {
  get(ownerUserId: string, profileId: string): ProviderProfile | undefined;
  /** In the user's order; a new profile goes last. */
  list(ownerUserId: string): ProviderProfile[];
  /**
   * The price currently set for one model, read on its own so a call can freeze it as it
   * leaves; `undefined` when the profile or model is unknown or has no price.
   */
  getModelPricing(ownerUserId: string, profileId: string, modelId: string): ModelPricing | undefined;
  insert(profile: ProviderProfile): void;
  /**
   * Rewrites name, baseURL, presetId and credentialRef, and replaces the model list with
   * `profile.models` as given, every capability layer included. Unknown or foreign ids throw.
   */
  update(profile: ProviderProfile): void;
  /** Deleting a profile deletes its Secret; usage rows keep their snapshot. */
  delete(ownerUserId: string, profileId: string): boolean;
  /** Numbers the given profiles 0, 1, 2… in that order; a foreign or unknown id throws. */
  reorder(ownerUserId: string, profileIds: readonly string[]): void;
  /**
   * Instance-wide, for "reset all credentials" (which also recovers from a master key that
   * can no longer decrypt the stored Secrets): every profile loses its credential reference.
   */
  clearAllCredentialRefs(): number;
}

/** A user's ASR profiles; several per user, `models` in the order the user gave. */
export interface AsrProfileRepository {
  get(ownerUserId: string, profileId: string): AsrProviderProfile | undefined;
  /** In the user's order; a new profile goes last. */
  list(ownerUserId: string): AsrProviderProfile[];
  /** As `ProviderProfileRepository.getModelPricing`, for a model of an ASR profile. */
  getModelPricing(ownerUserId: string, profileId: string, modelId: string): ModelPricing | undefined;
  insert(profile: AsrProviderProfile): void;
  /** Rewrites an existing profile of `profile.userId` in place (same `id`); `false` when there is none. */
  update(profile: AsrProviderProfile): boolean;
  /**
   * Deleting a profile deletes its Secret; usage rows keep their provider /
   * model snapshot. A default naming it is cleared by the caller (`clearAsrModelRefs`).
   */
  delete(ownerUserId: string, profileId: string): boolean;
  /** Numbers the given profiles 0, 1, 2… in that order; a foreign or unknown id throws. */
  reorder(ownerUserId: string, profileIds: readonly string[]): void;
  /**
   * Instance-wide, for "reset all credentials" (which also recovers from a master key that
   * can no longer decrypt the stored Secrets): every profile loses its credential reference.
   */
  clearAllCredentialRefs(): number;
}

/** At most one web search service per user. */
export interface WebSearchProfileRepository {
  get(ownerUserId: string): WebSearchProfile | undefined;
  /** Inserts or replaces the user's single profile. */
  put(profile: WebSearchProfile): void;
  /** Deletes it with its Secret; `false` when there was none. */
  delete(ownerUserId: string): boolean;
  /** Credential reset: every profile forgets its Secret reference (the Secrets go in the same transaction). */
  clearCredentials(): void;
}

/** A user's register of models Amber does not call; in the user's order. */
export interface OtherModelProfileRepository {
  get(ownerUserId: string, profileId: string): OtherModelProfile | undefined;
  /** In the user's order; a new profile goes last. */
  list(ownerUserId: string): OtherModelProfile[];
  insert(profile: OtherModelProfile): void;
  /** Rewrites name, note and models of an existing profile of `profile.userId`; `false` when there is none. */
  update(profile: OtherModelProfile): boolean;
  delete(ownerUserId: string, profileId: string): boolean;
  /** Numbers the given profiles 0, 1, 2… in that order; a foreign or unknown id throws. */
  reorder(ownerUserId: string, profileIds: readonly string[]): void;
}

export interface AsrUsageQuery {
  taskId?: string;
  contentId?: string;
  /** Inclusive lower bound on `createdAt`. */
  since?: number;
  /** Exclusive upper bound on `createdAt`. */
  until?: number;
}

export interface TokenUsageQuery extends AsrUsageQuery {
  feature?: TokenUsageFeature;
}

/** One row per LLM request that crossed the send boundary, written right after it. */
export interface TokenUsageRepository {
  insert(usage: TokenUsage): void;
  /** Oldest first (`createdAt`, then `id`). */
  list(ownerUserId: string, query?: TokenUsageQuery): TokenUsage[];
  /**
   * Attributes exactly the given invocations to the revision (or RollupPartial) they
   * produced, inside the publishing transaction; returns how many rows were updated.
   * Rows of other users are never touched.
   */
  attach(ownerUserId: string, invocationIds: readonly string[], artifactRevisionId: string): number;
}

/** What a job's remote end state adds to its usage row; every field is optional. */
export interface AsrJobReportFill {
  jobOutcome?: AsrJobOutcome;
  billedInputTokens?: number;
  billedOutputTokens?: number;
  billedAudioMs?: number;
  rawUsageJson?: string;
}

/**
 * One row per ASR submission that crossed the send boundary. Append-only, with one
 * exception: `fillJobReport` completes a job's row later, field by field.
 */
export interface AsrUsageRepository {
  insert(usage: AsrUsage): void;
  /** Oldest first. */
  list(ownerUserId: string, query?: AsrUsageQuery): AsrUsage[];
  /**
   * Writes each given field only where the row has none yet, located by `id` and owner
   * together: an earlier value is never overwritten and a job outcome never changes once
   * set. Returns whether the row exists for this owner.
   */
  fillJobReport(ownerUserId: string, id: string, report: AsrJobReportFill): boolean;
}

/** One terminology set per scope (global, collection or content) and owner. */
export interface TerminologyRepository {
  /** The set of one scope with its entries in `ordinal` order, if the owner has one. */
  get(ownerUserId: string, scope: TerminologyScope): TerminologySet | undefined;
  /**
   * Replaces the whole set of `set.scope` (entries included); a set without entries is
   * removed. A collection or content scope must name one of the owner's own.
   */
  put(set: TerminologySet): void;
  /**
   * The effective set for one Content: content scope, then each collection the Content
   * belongs to in ascending `CollectionItem.addedAt`, then global, merged by
   * `normalizedKey` with the earlier scope winning, ordered by scope then `ordinal`.
   */
  effectiveFor(ownerUserId: string, contentId: string): TerminologyEntry[];
  /** The effective set for a collection summary: collection scope, then global, merged the same way. */
  effectiveForCollection(ownerUserId: string, collectionId: string): TerminologyEntry[];
}

/**
 * Builtin templates have no owner and are visible to everyone; custom ones only to their
 * owner. Versions are append-only so every PromptRef stays resolvable.
 */
export interface SummaryTemplateRepository {
  /** A builtin or owned template, soft-deleted ones included. */
  get(ownerUserId: string, templateId: string): SummaryTemplate | undefined;
  /** Builtin templates first (by id), then the owner's (by id); soft-deleted ones only when asked. */
  list(ownerUserId: string, options?: { includeDeleted?: boolean }): SummaryTemplate[];
  getVersion(ownerUserId: string, templateId: string, version: number): SummaryTemplateVersion | undefined;
  /** Oldest first. */
  listVersions(ownerUserId: string, templateId: string): SummaryTemplateVersion[];
  /** A custom template (with `userId`) and its first version. */
  insert(template: SummaryTemplate, firstVersion: SummaryTemplateVersion): void;
  /** Appends `version.version`, which must be `currentVersion + 1`, and advances `currentVersion`. */
  addVersion(ownerUserId: string, version: SummaryTemplateVersion): void;
  rename(ownerUserId: string, templateId: string, name: string): void;
  /** Custom templates only; builtin ones cannot be deleted. */
  softDelete(ownerUserId: string, templateId: string, deletedAt: number): boolean;
  /**
   * Makes the builtin rows match the code: inserts missing templates and appends versions
   * the table lacks; never rewrites an existing version.
   */
  syncBuiltin(
    templates: ReadonlyArray<{ id: string; name: string; versions: ReadonlyArray<{ version: number; prompt: string }> }>,
    createdAt: number,
  ): void;
}

/**
 * The owner's own versions of the customizable system prompts. Versions are append-only;
 * clearing the current version restores the builtin text and keeps them all.
 */
export interface PromptOverrideRepository {
  /** Every prompt the owner has ever saved a version of, current version or not. */
  list(ownerUserId: string): PromptOverride[];
  get(ownerUserId: string, promptId: string): PromptOverride | undefined;
  getVersion(ownerUserId: string, promptId: string, version: number): PromptOverrideVersion | undefined;
  /** Oldest first. */
  listVersions(ownerUserId: string, promptId: string): PromptOverrideVersion[];
  /**
   * Appends `version`, which must be one more than the highest stored version (1 for the
   * first), then makes it current; the version row is written before it is pointed at.
   */
  addVersion(version: PromptOverrideVersion): void;
  /** Back to the builtin text; versions stay. `false` when the owner has no row for the prompt. */
  clearCurrent(ownerUserId: string, promptId: string, updatedAt: number): boolean;
}

export interface SummaryRepository {
  getArtifact(ownerUserId: string, artifactId: string): SummaryArtifact | undefined;
  findArtifact(ownerUserId: string, contentId: string, templateId: string): SummaryArtifact | undefined;
  /** The Content's summary artifacts, one per template. */
  listArtifacts(ownerUserId: string, contentId: string): SummaryArtifact[];
  /**
   * Stores an immutable revision, creating the `(contentId, templateId)` artifact with
   * `artifactId` on first use; returns the artifact actually used. Does not move current.
   */
  insertRevision(
    ownerUserId: string,
    input: { contentId: string; templateId: string; artifactId: string; revision: Omit<SummaryRevision, "artifactId"> },
  ): { artifactId: string };
  getRevision(ownerUserId: string, revisionId: string): SummaryRevision | undefined;
  /** Oldest first. */
  listRevisions(ownerUserId: string, artifactId: string): SummaryRevision[];
  /** The revision must belong to the artifact. */
  setCurrent(ownerUserId: string, artifactId: string, revisionId: string): void;
}

export interface CollectionSummaryRepository {
  getArtifact(ownerUserId: string, collectionId: string): CollectionSummaryArtifact | undefined;
  /** Like `SummaryRepository.insertRevision`, for the collection's single artifact. */
  insertRevision(
    ownerUserId: string,
    input: { collectionId: string; artifactId: string; revision: Omit<CollectionSummaryRevision, "artifactId"> },
  ): { artifactId: string };
  getRevision(ownerUserId: string, revisionId: string): CollectionSummaryRevision | undefined;
  /** Oldest first. */
  listRevisions(ownerUserId: string, collectionId: string): CollectionSummaryRevision[];
  getCurrent(ownerUserId: string, collectionId: string): CollectionSummaryRevision | undefined;
  setCurrent(ownerUserId: string, collectionId: string, revisionId: string): void;
  /**
   * Removes the collection's artifact with every revision and their partials; usage rows stay,
   * unlinked. `false` when the owner's collection has no artifact.
   */
  deleteArtifact(ownerUserId: string, collectionId: string): boolean;
}

/**
 * Rolling-summary intermediates: each group's partial, copied from its work-unit result in
 * the final publish transaction.
 */
export interface RollupPartialRepository {
  /** `owner` names the revision kind the partials belong to; that revision must be the owner's. */
  insertMany(ownerUserId: string, owner: "summary" | "collection_summary", partials: readonly RollupPartial[]): void;
  /** By `index`. */
  listByOwnerRevision(ownerUserId: string, ownerRevisionId: string): RollupPartial[];
}

export interface ChapterRepository {
  /** Used by the `no_platform_chapters` stage condition. */
  hasPlatformChapters(ownerUserId: string, contentId: string): boolean;
  /**
   * Stores platform chapters as a `ChapterRevision(origin = platform)`, creating the
   * Content's ChapterArtifact on first use. An existing platform revision with the same
   * chapters is reused instead, so reprocessing adds a platform revision only when the
   * chapters changed; `created` tells which happened.
   */
  insertPlatformRevision(
    ownerUserId: string,
    contentId: string,
    revision: { id: string; artifactId: string; chapters: readonly ChapterEntry[]; createdAt: number },
  ): { revisionId: string; created: boolean };
  /**
   * Stores AI chapters as a `ChapterRevision(origin = ai)` built from one transcript
   * revision, creating the Content's ChapterArtifact (with `artifactId`) on first use. It
   * does not move the current pointer.
   */
  insertAiRevision(
    ownerUserId: string,
    contentId: string,
    revision: {
      id: string;
      artifactId: string;
      transcriptRevisionId: string;
      chapters: ChapterRevision["chapters"];
      modelRef: ModelRefSnapshot;
      promptRef: PromptRef;
      promptRefs?: PromptRef[];
      promptSnapshot: string;
      /** The speakers the chapters were generated with; absent when none were read. */
      speakerContext?: SpeakerContextSnapshot;
      quality: ChapterRevision["quality"];
      createdAt: number;
    },
  ): void;
  getArtifact(ownerUserId: string, contentId: string): ChapterArtifact | undefined;
  getRevision(ownerUserId: string, revisionId: string): ChapterRevision | undefined;
  /** Every revision of the Content's ChapterArtifact, oldest first. */
  listRevisions(ownerUserId: string, contentId: string): ChapterRevision[];
  /** The revision the Content's ChapterArtifact currently points at. */
  getCurrent(ownerUserId: string, contentId: string): ChapterRevision | undefined;
  /** The revision must belong to the Content's ChapterArtifact. */
  setCurrent(ownerUserId: string, contentId: string, revisionId: string): void;
}

export interface ReferenceTextRepository {
  insert(ownerUserId: string, text: ReferenceText): void;
  listByContent(ownerUserId: string, contentId: string): ReferenceText[];
}

/** One account per `(userId, platform)`; deleting it deletes its Secret. */
export interface PlatformAccountRepository {
  get(ownerUserId: string, platform: Platform): PlatformAccount | undefined;
  list(ownerUserId: string): PlatformAccount[];
  insert(account: PlatformAccount): void;
  setStatus(ownerUserId: string, platform: Platform, status: PlatformAccountStatus, checkedAt: number | undefined): void;
  delete(ownerUserId: string, platform: Platform): boolean;
  /** Instance-wide, for "reset all credentials": every platform account is deleted and its Secret goes with it. */
  deleteAll(): number;
}

/**
 * Where a search looks: `global` covers every group including collections, `library` only
 * Contents with their transcript and summary hits, and a collection scope only that
 * collection's members; it names one of the owner's collections.
 */
export type SearchScope = { kind: "global" } | { kind: "library" } | { kind: "collection"; collectionId: string };

/**
 * How the query's terms are matched: FTS phrases, or a bounded `LIKE` scan for queries
 * shorter than three characters, which the trigram tokenizer cannot match.
 */
export interface SearchIndexQuery {
  /** Whitespace-separated terms; every term must occur. Matched literally, never as syntax. */
  terms: readonly string[];
  mode: "fts" | "like";
  scope: SearchScope;
  /** Hits kept per group. */
  groupLimit: number;
  /** Rows the `like` scan may inspect before grouping (`SEARCH_SHORT_QUERY_LIMIT`). */
  likeLimit: number;
}

/**
 * Who a matched sentence is given to, joined when the query runs (names are never indexed).
 * `confirmed`: the user reviewed the speakers of the revision the sentence belongs to.
 */
export interface SearchHitSpeaker {
  id: string;
  ordinal: number;
  name?: string;
  colorIndex: number;
  confirmed: boolean;
}

/** One matched projection row, best first within its kind; the indexed text is returned whole. */
export type SearchIndexHit =
  | { kind: "title" | "reference"; contentId: string; text: string }
  | { kind: "segment"; contentId: string; transcriptRevisionId: string; segmentId: string; startMs: number; text: string; speaker?: SearchHitSpeaker }
  | { kind: "summary"; contentId: string; artifactId: string; templateId: string; summaryRevisionId: string; text: string }
  | { kind: "collection"; collectionId: string; text: string }
  | {
      kind: "figure";
      contentId: string;
      figureId: string;
      /** 1-based place among the Content's live figures by display time, sort key, creation; read at query time. */
      ordinal: number;
      /** The frame's media time, on a capture. */
      capturedAtMs?: number;
      text: string;
    };

/** A speaker whose name matches a search, with the sentences the Content's primary gives them. */
export interface SearchSpeakerMatch {
  contentId: string;
  speakerId: string;
  ordinal: number;
  name: string;
  colorIndex: number;
  sentences: number;
}

/**
 * The FTS5 search projection. It is never a source of truth: every write that
 * changes the corpus (a Content's title, primary revision, current summaries or reference
 * texts; a Collection's name or description; deletions) calls `sync*` / `remove*` in the
 * same transaction, and `rebuild` derives the whole table again from the business tables.
 * Collection membership is not projected: a collection scope filters through
 * `collection_item` at query time.
 */
export interface SearchIndexRepository {
  /** Re-derives every row of one Content (title, primary segments, current summaries, reference texts). */
  syncContent(ownerUserId: string, contentId: string): void;
  removeContent(ownerUserId: string, contentId: string): void;
  syncCollection(ownerUserId: string, collectionId: string): void;
  removeCollection(ownerUserId: string, collectionId: string): void;
  /**
   * Re-derives one figure's caption row: present only while the figure is live, its caption is
   * not empty and its Content is outside the trash. `syncContent` covers every figure of the
   * Content too; this is for a change to one figure.
   */
  syncFigure(ownerUserId: string, contentId: string, figureId: string): void;
  /** Hits of the owner within the scope; titles and template ids are joined from the business tables. */
  query(ownerUserId: string, query: SearchIndexQuery): SearchIndexHit[];
  /**
   * Chat retrieval when the transcript does not fit the model's budget: segments of one
   * revision of the owner ranked by `bm25()` against the OR of the question's character
   * trigrams; ids best first. `speakerIds` keeps only sentences of those speakers, in the
   * query itself, so the limit counts their sentences only.
   */
  matchSegments(ownerUserId: string, transcriptRevisionId: string, question: string, limit: number, options?: { speakerIds?: readonly string[] }): string[];
  /**
   * Speakers of the owner whose name contains every term, matched literally in the business
   * tables (names are not in the projection), in Contents that are not in the trash and whose
   * primary revision gives them at least one sentence. One entry per speaker of a Content —
   * the same name in two Contents is two entries. Most sentences first.
   */
  matchSpeakers(ownerUserId: string, terms: readonly string[], limit: number): SearchSpeakerMatch[];
  /** Drops and re-derives the projection of every user. */
  rebuild(): void;
  /** False when the FTS integrity check fails or the projection is missing while data exists. */
  healthy(): boolean;
}

/** A thread with what is derived from its messages when read. */
export interface ChatThreadSummary extends ChatThread {
  /** Text of its first user message (`createdAt`, then `id`); absent while it has none. */
  firstQuestion?: string;
  /** `createdAt` of its newest message; absent while it has none. */
  lastMessageAt?: number;
}

/** The outcome of a streamed answer. */
export type ChatMessageOutcome = Pick<ChatMessage, "id" | "text" | "status" | "citations" | "suggestions" | "webSearch" | "error" | "finishedAt">;

/**
 * Chat threads of a Content. A message changes only once, to its final state; a compaction
 * only ever moves its end to an earlier message. Deleting a turn or a thread deletes rows.
 */
export interface ChatRepository {
  /** The Content's threads, newest first (`createdAt`, then `id`, descending). */
  listThreads(ownerUserId: string, contentId: string): ChatThreadSummary[];
  getThread(ownerUserId: string, threadId: string): ChatThreadSummary | undefined;
  /** The Content's newest thread. */
  latestThread(ownerUserId: string, contentId: string): ChatThreadSummary | undefined;
  insertThread(ownerUserId: string, thread: ChatThread): void;
  /** Deletes the thread with its messages and compactions; usage rows keep their snapshot. */
  deleteThread(ownerUserId: string, threadId: string): boolean;
  /** Deletes every thread of the Content; returns how many. */
  deleteThreadsOf(ownerUserId: string, contentId: string): number;
  /** Sets or clears (`undefined`) the thread's own title and its pin; `false` when it is not the owner's. */
  updateThread(ownerUserId: string, threadId: string, fields: { customTitle: string | undefined; pinnedAt: number | undefined }): boolean;
  /** Oldest first (`createdAt`, then `id`). */
  listMessages(ownerUserId: string, threadId: string): ChatMessage[];
  getMessage(ownerUserId: string, messageId: string): ChatMessage | undefined;
  insertMessage(ownerUserId: string, message: ChatMessage): void;
  /** Writes the outcome of a streamed answer. */
  finishMessage(ownerUserId: string, message: ChatMessageOutcome): void;
  /**
   * Records the material an answer was finally planned with, before it streams, so a failed
   * or interrupted answer keeps it too; `false` when the owner has no such answer (it may
   * have gone with its thread meanwhile).
   */
  recordContextUsed(ownerUserId: string, messageId: string, contextUsed: ChatContextUsed): boolean;
  /**
   * Deletes the owner's messages among `messageIds`; usage rows that named them keep their
   * snapshot. No compaction may still end on one of them. Returns how many went.
   */
  deleteMessages(ownerUserId: string, messageIds: readonly string[]): number;
  getCompaction(ownerUserId: string, compactionId: string): ChatCompaction | undefined;
  /** Oldest first (`createdAt`, then `id`). */
  listCompactions(ownerUserId: string, threadId: string): ChatCompaction[];
  /** Inserts the compaction and makes it the thread's current one. */
  insertCompaction(ownerUserId: string, compaction: ChatCompaction): void;
  /** Re-anchors a compaction on an earlier message of its thread; nothing else of it changes. */
  moveCompaction(ownerUserId: string, compactionId: string, throughMessageId: string): void;
  /** The thread's current compaction must not be this one any more. */
  deleteCompaction(ownerUserId: string, compactionId: string): void;
  /** `undefined` clears it. */
  setCurrentCompaction(ownerUserId: string, threadId: string, compactionId: string | undefined): void;
  /** Start-up: answers left `streaming` by a previous process become `interrupted` at `finishedAt`; returns how many. */
  interruptStreaming(finishedAt: number): number;
}

export interface HighlightRepository {
  /**
   * Stores AI highlights built from one transcript revision of the Content, creating the
   * Content's HighlightArtifact (with `artifactId`) on first use. It does not move the
   * current pointer.
   */
  insertRevision(
    ownerUserId: string,
    contentId: string,
    revision: {
      id: string;
      artifactId: string;
      transcriptRevisionId: string;
      items: HighlightRevision["items"];
      modelRef: ModelRefSnapshot;
      promptRef: PromptRef;
      promptRefs?: PromptRef[];
      promptSnapshot: string;
      /** The speakers the highlights were picked with; absent when none were read. */
      speakerContext?: SpeakerContextSnapshot;
      quality: HighlightRevision["quality"];
      createdAt: number;
    },
  ): void;
  getArtifact(ownerUserId: string, contentId: string): HighlightArtifact | undefined;
  getRevision(ownerUserId: string, revisionId: string): HighlightRevision | undefined;
  /** The revision the Content's HighlightArtifact currently points at. */
  getCurrent(ownerUserId: string, contentId: string): HighlightRevision | undefined;
  /** The revision must belong to the Content's HighlightArtifact. */
  setCurrent(ownerUserId: string, contentId: string, revisionId: string): void;
}

export interface TranslationRepository {
  getArtifact(ownerUserId: string, contentId: string, targetLanguage: string): TranslationArtifact | undefined;
  /** Every TranslationArtifact of the Content, by target language. */
  listArtifacts(ownerUserId: string, contentId: string): TranslationArtifact[];
  /**
   * Points the language's TranslationArtifact at a `translated` revision of the Content in
   * that language, creating the artifact (with `artifactId`) on first use.
   */
  setCurrent(ownerUserId: string, contentId: string, targetLanguage: string, revisionId: string, artifactId: string): void;
  /** Removes the language's TranslationArtifact; its revisions are not touched. */
  deleteArtifact(ownerUserId: string, contentId: string, targetLanguage: string): boolean;
}

/** Position in the latest-first listing of note groups. */
export interface NoteGroupCursor {
  latestAt: number;
  contentId: string;
}

/** One Content that has notes: how many, and when the newest was created. */
export interface NoteGroup {
  contentId: string;
  count: number;
  latestAt: number;
}

/** What a figure change may set; `anchor: null` / `caption: null` clear them. */
export interface FigurePatch {
  caption?: string | null;
  widthRatio?: number;
  displayMs?: number;
  anchor?: ContentFigure["anchor"] | null;
  sortKey?: number;
}

export interface FigureRepository {
  /** A figure of the owner, deleted or not. */
  get(ownerUserId: string, figureId: string): ContentFigure | undefined;
  /** Every figure of the Content: live ones and those still restorable. */
  listByContent(ownerUserId: string, contentId: string): ContentFigure[];
  /** Live and recently deleted figures of the Content, the number its limit counts. */
  countByContent(ownerUserId: string, contentId: string): number;
  /** Inserts the metadata and the image bytes together. */
  insert(figure: ContentFigure, image: Uint8Array): void;
  /**
   * Applies the patch when the stored version is `expectedVersion`, bumping it; `undefined`
   * when the figure is missing, `"version_mismatch"` (with the current version) when it moved on.
   */
  update(ownerUserId: string, figureId: string, expectedVersion: number, patch: FigurePatch, now: number): ContentFigure | { conflict: "version_mismatch"; currentVersion: number } | undefined;
  /** Marks it deleted (idempotent) or restores it, bumping the version. */
  setDeleted(ownerUserId: string, figureId: string, deletedAt: number | undefined, now: number): ContentFigure | undefined;
  /** The WebP bytes. */
  getImage(ownerUserId: string, figureId: string): Uint8Array | undefined;
  /** Removes figures deleted before `before` with their images; returns the removed ids by owner and Content. */
  purgeDeleted(before: number, limit: number): Array<{ userId: string; contentId: string; figureId: string }>;
  /**
   * Removes one figure for good, with its image, only while it belongs to the owner and this
   * Content, is deleted and is still at `expectedVersion`; all of that is checked by the one
   * delete itself. True when it was removed. The caller updates the search entry.
   */
  purgeDeletedFigure(ownerUserId: string, contentId: string, figureId: string, expectedVersion: number): boolean;
}

/** A cover image to store: WebP bytes already normalized, with their dimensions and digest. */
export interface ContentCoverImageInput {
  bytes: Uint8Array;
  width: number;
  height: number;
  /** Lowercase hex SHA-256 of `bytes`. */
  sha256: string;
}

/** A stored cover with the version that names it to caches (`Content.coverImageVersion`). */
export interface ContentCoverImage extends ContentCoverImageInput {
  version: number;
}

/**
 * Local copies of Content covers, one per Content, going with it on purge. A write stores the
 * copy and raises `content.cover_image_version` (absent → 1, n → n + 1) together or not at all,
 * never touching the Content's `updatedAt`. Writes refuse a Content that is in the trash, like
 * the description; reads follow the trash split of `ContentRepository`.
 */
export interface ContentCoverRepository {
  /** The cover of the owner's Content outside the trash. */
  get(ownerUserId: string, contentId: string): ContentCoverImage | undefined;
  /** The cover whether or not the Content is in the trash: for the trash's own cover route. */
  getIncludingTrashed(ownerUserId: string, contentId: string): ContentCoverImage | undefined;
  /**
   * Stores or replaces the cover and returns the new version. Throws `not_found` when the
   * Content is missing, not the owner's or in the trash; on any failure neither the copy nor
   * the version changes, even if the caller's transaction carries on.
   */
  put(ownerUserId: string, contentId: string, image: ContentCoverImageInput, now: number): number;
  /**
   * Stores the cover only when the Content has none yet (the `source` stage and content pack
   * merges never replace one); returns whether it wrote. Same refusals and atomicity as `put`.
   */
  putIfAbsent(ownerUserId: string, contentId: string, image: ContentCoverImageInput, now: number): boolean;
  /**
   * Stores or replaces the cover only while the Content is still as the download found it: the
   * owner's, outside the trash, `cover_url` equal to `expected.coverUrl` (when given) and
   * `cover_image_version` equal to `expected.version` (`undefined`: still no copy). Writes and
   * raises the version when all hold. Otherwise nothing is written: `unchanged` when the copy
   * there now has the same digest (the same image is already stored), `superseded` when it does
   * not, `gone` when the Content is missing, another owner's or in the trash. Never throws for
   * an unmet condition; the same atomicity as `put`.
   */
  putIf(ownerUserId: string, contentId: string, image: ContentCoverImageInput, now: number, expected: ContentCoverExpectation): ContentCoverWriteOutcome;
  /**
   * Replaces `content.cover_url` with `next` only while it still equals `expected` and the
   * Content is the owner's and outside the trash; returns whether it wrote. `updated_at` stays,
   * like any cover write.
   */
  replaceCoverUrl(ownerUserId: string, contentId: string, expected: string, next: string): boolean;
  /**
   * Ids of the owner's backfill candidates in ascending order, after `afterId` when given, at
   * most `limit`: outside the trash, from a platform, with a cover URL and no local copy.
   */
  listBackfillCandidates(ownerUserId: string, afterId: string | undefined, limit: number): string[];
  /** How many backfill candidates the owner has, after `afterId` when given. */
  countBackfillCandidates(ownerUserId: string, afterId?: string): number;
  /** Bytes of all the owner's local cover copies, the trashed Contents' included. */
  totalBytes(ownerUserId: string): number;
}

/** What a conditional cover write expects to find; see `ContentCoverRepository.putIf`. */
export interface ContentCoverExpectation {
  /** `content.cover_url` must still be this; absent: not checked. */
  coverUrl?: string;
  /** `content.cover_image_version` must still be this; `undefined`: there must still be no copy. */
  version: number | undefined;
}

export type ContentCoverWriteOutcome =
  | { outcome: "written"; version: number }
  | { outcome: "unchanged"; version: number }
  | { outcome: "superseded" }
  | { outcome: "gone" };

export interface DanmakuSnapshotRecord {
  contentId: string;
  platformPartId: string;
  fetchedAt: number;
  items: DanmakuItem[];
}

export interface DanmakuRepository {
  get(ownerUserId: string, contentId: string): DanmakuSnapshotRecord | undefined;
  /** When and how many, without reading the items. */
  summary(ownerUserId: string, contentId: string): { platformPartId: string; fetchedAt: number; count: number } | undefined;
  /** Replaces the Content's snapshot whole. */
  put(ownerUserId: string, snapshot: DanmakuSnapshotRecord): void;
}

/**
 * The user's choices to merge a carried Content or collection into a local one of another
 * identity. Rows go with their target; one identity may map to several targets.
 */
export interface TransferOriginRepository {
  contentTargets(ownerUserId: string, originId: string): string[];
  addContentTarget(ownerUserId: string, originId: string, contentId: string, now: number): void;
  collectionTargets(ownerUserId: string, originId: string): string[];
  addCollectionTarget(ownerUserId: string, originId: string, collectionId: string, now: number): void;
  /** The owner's Contents whose transfer identity (`origin_id ?? id`) is `originId`, those in the trash included (a preview reports them as such). */
  contentsByIdentity(ownerUserId: string, originId: string): Content[];
  /** The owner's collections whose transfer identity is `originId`. */
  collectionsByIdentity(ownerUserId: string, originId: string): Collection[];
}

/** A note with the start time of its first sentence, which orders it and is shown with it. */
export type TimedNote = Note & { startMs: number };

export interface NoteRepository {
  get(ownerUserId: string, noteId: string): TimedNote | undefined;
  /** In reading order of the anchor: start sentence `startMs`, then `startOffset`, `createdAt`, `id`. */
  listByContent(ownerUserId: string, contentId: string): TimedNote[];
  countByContent(ownerUserId: string, contentId: string): number;
  insert(note: Note): void;
  /** Only `mark / color / comment` can change; `comment: undefined` inside `patch` clears it. */
  update(ownerUserId: string, noteId: string, patch: { mark?: NoteMark; color?: NoteColor; comment?: string | undefined }, updatedAt: number): boolean;
  delete(ownerUserId: string, noteId: string): boolean;
  /** Latest first (`latestAt`, then `contentId`), from `position`; trashed Contents are left out. */
  listGroups(ownerUserId: string, position: ListPosition<NoteGroupCursor>): NoteGroup[];
  /** Contents outside the trash that have notes. */
  countGroups(ownerUserId: string): number;
}

/**
 * The instance-level queue of files to remove, not owned by any user, so it outlives a
 * deleted user. Purges register files here in the transaction that deletes their rows and a
 * worker removes them afterwards. Rows are unique per `(store, rootPath, storageRef)`.
 */
export interface PendingFileDeleteRepository {
  /** Registers a file; one already registered for the same root and ref keeps its row. */
  insert(entry: PendingFileDelete): void;
  /** Rows due at `now`, earliest first. */
  listDue(now: number, limit: number): PendingFileDelete[];
  /** Every row of one store, whatever its due time. */
  listByStore(store: PendingFileDelete["store"]): PendingFileDelete[];
  /** Records a failed attempt. */
  reschedule(id: string, attempts: number, nextAttemptAt: number, lastError: string | undefined): void;
  delete(id: string): void;
  /** The earliest `nextAttemptAt` of any row. */
  earliestAttemptAt(): number | undefined;
}

/** Entity repositories available inside a transaction. */
export interface RepositoryScope {
  users: UserRepository;
  sessions: SessionRepository;
  networkAllowlist: NetworkAllowlistRepository;
  contents: ContentRepository;
  collections: CollectionRepository;
  mediaAssets: MediaAssetRepository;
  transcripts: TranscriptRepository;
  speakers: SpeakerRepository;
  speakerConfirmations: SpeakerConfirmationRepository;
  revisionReferences: RevisionReferenceRepository;
  secretEnvelopes: SecretEnvelopeStore;
  importBatches: ImportBatchRepository;
  tasks: TaskRepository;
  stageRuns: StageRunRepository;
  workUnits: WorkUnitRepository;
  idempotency: IdempotencyRepository;
  instanceSettings: InstanceSettingsRepository;
  userSettings: UserSettingsRepository;
  providerProfiles: ProviderProfileRepository;
  asrProfiles: AsrProfileRepository;
  otherModelProfiles: OtherModelProfileRepository;
  webSearchProfiles: WebSearchProfileRepository;
  asrUsage: AsrUsageRepository;
  terminology: TerminologyRepository;
  tokenUsage: TokenUsageRepository;
  chapters: ChapterRepository;
  highlights: HighlightRepository;
  translations: TranslationRepository;
  summaryTemplates: SummaryTemplateRepository;
  promptOverrides: PromptOverrideRepository;
  summaries: SummaryRepository;
  collectionSummaries: CollectionSummaryRepository;
  rollupPartials: RollupPartialRepository;
  referenceTexts: ReferenceTextRepository;
  platformAccounts: PlatformAccountRepository;
  search: SearchIndexRepository;
  chat: ChatRepository;
  notes: NoteRepository;
  figures: FigureRepository;
  contentCovers: ContentCoverRepository;
  danmaku: DanmakuRepository;
  transferOrigins: TransferOriginRepository;
  pendingFileDeletes: PendingFileDeleteRepository;
}

/** Rejects callbacks that return a promise: a transaction cannot stay open across an await. */
export type NotPromise<T> = T extends PromiseLike<unknown> ? never : T;

/**
 * Persistence boundary. A result is published in exactly one transaction: new revision,
 * provenance, current pointers, token usage and WorkUnit / StageRun terminal states
 * commit together or not at all. This publication point is also what a backup export holds
 * back while it takes its snapshot.
 *
 * Transactions are synchronous: the callback runs to completion before commit, and a
 * thrown error rolls everything back. Slow or remote work happens before or after, never
 * inside.
 */
export interface Repository {
  withTransaction<T>(work: (scope: RepositoryScope) => NotPromise<T>): T;
}
