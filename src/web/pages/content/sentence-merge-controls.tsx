import { CornerLeftDown, CornerLeftUp, Trash2 } from "lucide-react";
import { createContext, useCallback, useContext, useId, useLayoutEffect, useMemo, useRef, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { isEmptySentence, mergeAdjacent, mergeEligibility, removeEmptySentences, type MergeContext, type MergeRefusal, type MergeResult } from "../../../shared/sentence-merge.ts";
import { blockedComboOf } from "../../shortcut-registry.tsx";
import { Button, FOCUS_RING } from "../../ui/button.tsx";
import { TextAction } from "../../ui/notice.tsx";
import { Tooltip } from "../../ui/tooltip.tsx";
import type { SentenceEditorHandle } from "./sentence-editor.tsx";
import { draftKey, type DraftSegment } from "./speaker-draft.ts";

/** What the rows' merge and empty-line controls read and do. */
export interface SentenceMergeEditing {
  /**
   * The left index of the pair a merge at `index` joins: the sentence before, or, for an empty
   * first sentence, the sentence itself with the one after.
   */
  mergeLeftOf(index: number): number;
  /** Why the sentence at `index` cannot be merged; `undefined` when it can. */
  mergeBlock(index: number): MergeRefusal | undefined;
  merge(index: number): void;
  /** Why the empty line at `index` cannot be removed; `undefined` when it can. */
  removeBlock(index: number): MergeRefusal | undefined;
  removeEmpty(index: number): void;
  /** Indices of the empty lines on screen (all of them without a filter). */
  emptyIndices: readonly number[];
  /** A filter limits which empty lines count. */
  filtered: boolean;
  /** Why the empty lines counted cannot all be removed; `undefined` when they can. */
  removeAllBlock: MergeRefusal | undefined;
  removeAll(): void;
  /** Reads the chapters again; merging waits for them. */
  retryChapters(): void;
}

/** Undo without Shift: the editor's or the input's, never a join. */
const UNDO_COMBOS = new Set(["Ctrl+Z", "Meta+Z"]);

const SentenceMergeContext = createContext<SentenceMergeEditing | undefined>(undefined);

export function SentenceMergeProvider(props: { value: SentenceMergeEditing; children: ReactNode }) {
  return <SentenceMergeContext.Provider value={props.value}>{props.children}</SentenceMergeContext.Provider>;
}

export function useSentenceMergeContext(): SentenceMergeEditing {
  const value = useContext(SentenceMergeContext);
  if (value === undefined) throw new Error("SentenceMergeProvider missing");
  return value;
}

/**
 * Joining sentences and removing empty lines in the transcript draft, as the editor offers them:
 * the rules for the draft as it is on screen, the actions, and Backspace in a sentence's input.
 * `chapterStarts` is `undefined` while the chapters have not been read successfully: merging is
 * refused then (a chapter start cannot be ruled out), while text edits and removing empty lines
 * go on. Each action is one undoable step; a refused one is announced and changes nothing.
 */
export function useSentenceMerge(args: {
  segments: readonly DraftSegment[];
  /** Who each sentence reads as (`null` = unassigned). */
  resolved: ReadonlyArray<string | null>;
  chapterStarts: ReadonlySet<number> | undefined;
  visible: ReadonlySet<number> | undefined;
  locked: boolean;
  /** How joined text reads; see `MergeContext.joinMarked`. */
  joinMarked: boolean;
  handleRef: RefObject<SentenceEditorHandle<DraftSegment> | null>;
  /** Says something to assistive technology. */
  announce: (text: string) => void;
  /** Told before a merge is applied, from which draft, and which sentence is joined into which (by key). */
  onMerge: (before: readonly DraftSegment[], leftKey: string, rightKey: string) => void;
  /** Told before any structural change is applied (the speaker selection goes with it). */
  onStructureChange: () => void;
  onRetryChapters: () => void;
}): { context: MergeContext; contextValue: SentenceMergeEditing; onKeyDown: (event: KeyboardEvent<HTMLElement>) => void } {
  const { t } = useTranslation();
  const { segments, resolved, chapterStarts, visible, locked, joinMarked, handleRef, announce, onMerge, onStructureChange, onRetryChapters } = args;
  const context = useMemo<MergeContext>(
    () => ({ joinMarked, chapterStarts, visible, speakerOf: (index) => resolved[index] ?? null, locked }),
    [joinMarked, chapterStarts, visible, resolved, locked],
  );
  const emptyIndices = useMemo(
    () => segments.flatMap((segment, index) => ((visible === undefined || visible.has(index)) && isEmptySentence(segment) ? [index] : [])),
    [segments, visible],
  );

  // Actions run later (keys, clicks) read the draft as it is then.
  const latest = useRef({ segments, context, announce, onMerge, onStructureChange });
  latest.current = { segments, context, announce, onMerge, onStructureChange };
  /** Where the caret goes once the draft a step produced is on screen. */
  const pendingFocus = useRef<{ next: readonly DraftSegment[]; key: string; caret: number } | undefined>(undefined);
  // Before paint, so the caret never shows anywhere else first.
  useLayoutEffect(() => {
    const pending = pendingFocus.current;
    if (pending === undefined || segments !== pending.next) return;
    pendingFocus.current = undefined;
    const at = segments.findIndex((segment, index) => draftKey(segment, index) === pending.key);
    if (at >= 0) handleRef.current?.focusSentenceAt(at, pending.caret);
  }, [segments, handleRef]);

  const actions = useMemo(() => {
    const apply = (result: Extract<MergeResult<DraftSegment>, { kind: "ok" }>, label: string, done: string): void => {
      pendingFocus.current = { next: result.items, ...result.focus };
      latest.current.onStructureChange();
      handleRef.current?.applyBatch(result.items, label);
      latest.current.announce(done);
    };
    const refuse = (reason: MergeRefusal): void => latest.current.announce(t(`paragraphEditor.sentence.blocked.${reason}`));
    /** Joins the sentence after `left` into it; whether it did. */
    const merge = (left: number): boolean => {
      const { segments: all, context: now } = latest.current;
      const result = mergeAdjacent(all, left, now);
      if (result.kind === "refused") refuse(result.reason);
      if (result.kind !== "ok") return false;
      latest.current.onMerge(all, draftKey(all[left] as DraftSegment, left), draftKey(all[left + 1] as DraftSegment, left + 1));
      apply(result, t("paragraphEditor.sentence.undo.merge"), t("paragraphEditor.sentence.done.merge"));
      return true;
    };
    const remove = (indices: readonly number[]): void => {
      const { segments: all, context: now } = latest.current;
      const result = removeEmptySentences(all, indices, now);
      if (result.kind === "refused") refuse(result.reason);
      if (result.kind !== "ok") return;
      apply(result, t("paragraphEditor.sentence.undo.remove"), t("paragraphEditor.sentence.done.remove", { count: all.length - result.items.length }));
    };
    return { merge, remove };
  }, [handleRef, t]);

  const contextValue = useMemo<SentenceMergeEditing>(() => {
    const mergeLeftOf = (index: number): number => (index === 0 && segments[0] !== undefined && isEmptySentence(segments[0]) ? 0 : index - 1);
    const mergeBlock = (index: number): MergeRefusal | undefined => {
      const verdict = mergeEligibility(segments, mergeLeftOf(index), context);
      return verdict === "ok" ? undefined : verdict;
    };
    const removeBlock = (index: number): MergeRefusal | undefined => (locked ? "locked" : segments.length <= 1 || segments[index] === undefined ? "last" : undefined);
    return {
      mergeLeftOf,
      mergeBlock,
      merge: (index) => void actions.merge(mergeLeftOf(index)),
      removeBlock,
      removeEmpty: (index) => actions.remove([index]),
      emptyIndices,
      filtered: visible !== undefined,
      removeAllBlock: locked ? "locked" : emptyIndices.length >= segments.length ? "last" : undefined,
      removeAll: () => actions.remove(emptyIndices),
      retryChapters: onRetryChapters,
    };
  }, [segments, context, locked, emptyIndices, visible, actions, onRetryChapters]);

  /**
   * Backspace in a sentence's input joins it into the sentence before: in an empty line (an
   * empty first line joins the next one instead), or with the caret at the very start and
   * nothing selected. Ctrl/⌘+Z is recognized first and left alone (the editor's undo or the
   * input's); any other modifier (Ctrl+Backspace deletes a word), an input method composing, a
   * held key repeating, or a selection keep the input's own behaviour. A refused merge does not
   * take the key: it is announced and the input does what it would anyway.
   */
  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>): void => {
      if (event.defaultPrevented) return;
      const native = event.nativeEvent;
      if (native.isComposing || native.keyCode === 229) return;
      const combo = blockedComboOf(native);
      if (UNDO_COMBOS.has(combo)) return;
      // With any modifier the combination is no longer plain Backspace.
      if (combo !== "Backspace" || event.key !== "Backspace" || event.repeat) return;
      const target = event.target;
      if (!(target instanceof HTMLTextAreaElement)) return;
      const row = target.closest<HTMLElement>("[data-sentence-index]");
      const index = row === null ? Number.NaN : Number(row.dataset["sentenceIndex"]);
      const item = latest.current.segments[index];
      if (!Number.isInteger(index) || item === undefined || target.selectionStart !== target.selectionEnd) return;
      const empty = isEmptySentence(item);
      if (!empty && (target.selectionStart !== 0 || index === 0)) return;
      if (actions.merge(index === 0 ? 0 : index - 1)) event.preventDefault();
    },
    [actions],
  );

  return { context, contextValue, onKeyDown };
}

/**
 * 「并入上一句」 under the active sentence, next to the paragraph and split actions; 「并入下一句」
 * for an empty first sentence. When it is off, why is said right next to it, with a retry when
 * the chapters failed to load.
 */
export function MergeSentenceControl(props: { index: number }) {
  const { t } = useTranslation();
  const editing = useSentenceMergeContext();
  const reasonId = useId();
  const down = editing.mergeLeftOf(props.index) === props.index;
  const blocked = editing.mergeBlock(props.index);
  const Icon = down ? CornerLeftDown : CornerLeftUp;
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1" data-testid="merge-control">
      <Button
        size="sm"
        variant="ghost"
        disabled={blocked !== undefined}
        onClick={() => editing.merge(props.index)}
        {...(blocked === undefined ? {} : { "aria-describedby": reasonId })}
        data-testid="merge-action"
        data-direction={down ? "down" : "up"}
      >
        <Icon size={14} aria-hidden="true" />
        {t(down ? "paragraphEditor.sentence.mergeDown" : "paragraphEditor.sentence.mergeUp")}
      </Button>
      {blocked === undefined ? null : (
        <span id={reasonId} className="text-note text-muted" data-testid="merge-blocked" data-reason={blocked}>
          {t(`paragraphEditor.sentence.blocked.${blocked}`)}
          {blocked === "chapters" ? (
            <>
              {" · "}
              <TextAction onClick={editing.retryChapters} data-testid="merge-retry-chapters">
                {t("paragraphEditor.sentence.retryChapters")}
              </TextAction>
            </>
          ) : null}
        </span>
      )}
    </div>
  );
}

/**
 * A quiet action inside an empty sentence's input. An action that is off stays focusable and
 * names why in its tooltip and description, since there is no room to say it beside it.
 */
function InlineAction(props: { label: string; reason: string | undefined; icon: ReactNode; onClick: () => void; testId: string; reasonKey: MergeRefusal | undefined }) {
  const reasonId = useId();
  return (
    <Tooltip content={props.reason ?? props.label}>
      <button
        type="button"
        aria-disabled={props.reason !== undefined}
        {...(props.reason === undefined ? {} : { "aria-describedby": reasonId })}
        className={`inline-flex h-6 items-center gap-1 rounded px-1.5 text-xs text-muted transition-colors duration-150 motion-reduce:transition-none hover:bg-sunken hover:text-ink aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:hover:bg-transparent aria-disabled:hover:text-muted ${FOCUS_RING}`}
        onClick={props.onClick}
        data-testid={props.testId}
        {...(props.reasonKey === undefined ? {} : { "data-reason": props.reasonKey })}
      >
        {props.icon}
        <span className="@max-[400px]/line:sr-only">{props.label}</span>
        {props.reason === undefined ? null : (
          <span id={reasonId} className="sr-only">
            {props.reason}
          </span>
        )}
      </button>
    </Tooltip>
  );
}

/**
 * 「并入上一句」 and 「删除空行」 inside an empty sentence's input, at its right edge. Placed over
 * the input rather than beside or under it, so emptying a sentence does not move anything.
 */
export function EmptyLineActions(props: { index: number }) {
  const { t } = useTranslation();
  const editing = useSentenceMergeContext();
  const down = editing.mergeLeftOf(props.index) === props.index;
  const mergeBlocked = editing.mergeBlock(props.index);
  const removeBlocked = editing.removeBlock(props.index);
  const Icon = down ? CornerLeftDown : CornerLeftUp;
  return (
    <>
      <InlineAction
        label={t(down ? "paragraphEditor.sentence.mergeDown" : "paragraphEditor.sentence.mergeUp")}
        reason={mergeBlocked === undefined ? undefined : t(`paragraphEditor.sentence.blocked.${mergeBlocked}`)}
        reasonKey={mergeBlocked}
        icon={<Icon size={13} aria-hidden="true" />}
        onClick={() => editing.merge(props.index)}
        testId="empty-line-merge"
      />
      <InlineAction
        label={t("paragraphEditor.sentence.removeEmpty")}
        reason={removeBlocked === undefined ? undefined : t(`paragraphEditor.sentence.blocked.${removeBlocked}`)}
        reasonKey={removeBlocked}
        icon={<Trash2 size={13} aria-hidden="true" />}
        onClick={() => editing.removeEmpty(props.index)}
        testId="empty-line-remove"
      />
    </>
  );
}

/**
 * The count of empty lines on screen, next to the save state, and removing them all at once. It
 * sits in the toolbar so that its coming and going never moves the sentences being typed in.
 */
export function EmptyLinesNotice() {
  const { t } = useTranslation();
  const editing = useSentenceMergeContext();
  const reasonId = useId();
  const count = editing.emptyIndices.length;
  if (count === 0) return null;
  const blocked = editing.removeAllBlock;
  return (
    <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted" data-testid="empty-lines-notice">
      <span aria-hidden="true">·</span>
      <span className="tabular-nums" role="status">
        {t(editing.filtered ? "paragraphEditor.sentence.emptyNoticeFiltered" : "paragraphEditor.sentence.emptyNotice", { count })}
      </span>
      <span aria-hidden="true">·</span>
      <TextAction
        className="font-medium disabled:cursor-not-allowed disabled:text-muted disabled:no-underline"
        disabled={blocked !== undefined}
        onClick={editing.removeAll}
        {...(blocked === undefined ? {} : { "aria-describedby": reasonId })}
        data-testid="empty-lines-remove"
      >
        {t("paragraphEditor.sentence.removeAll")}
      </TextAction>
      {blocked === undefined ? null : (
        <span id={reasonId} className="text-note" data-testid="empty-lines-blocked" data-reason={blocked}>
          {t(`paragraphEditor.sentence.blocked.${blocked}`)}
        </span>
      )}
    </span>
  );
}
