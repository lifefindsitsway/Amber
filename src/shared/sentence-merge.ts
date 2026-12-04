import { hasExplicitParagraphs, removeSentencesWithParagraphs, type ParagraphItem } from "./paragraph-marks.ts";
import { readingSeparator } from "./reading.ts";

/**
 * Joining two neighbouring sentences of a transcript draft into one, and dropping lines left
 * without text, as pure functions. The editor applies a result as one undoable step; a refusal
 * or a no-op changes nothing, so it is neither undoable nor saved. Unchanged items keep their
 * identity, as everywhere in draft editing, so undo snapshots share them.
 */

/** What the merge and removal rules read of a draft sentence. */
export interface MergeItem extends ParagraphItem {
  id?: string;
  startMs: number;
  endMs: number;
  text: string;
  sourceSegmentIds: readonly string[];
  speakerReview?: string;
}

/**
 * Why an operation is refused:
 * - `edge`: no sentence on the other side, or an index that is not one the operation applies
 *   to (out of range; for removal, a line that still has text);
 * - `chapter`: the right sentence opens a chapter, which always starts a paragraph;
 * - `chapters`: the chapters could not be read, so a chapter start cannot be ruled out;
 * - `speaker`: the two sentences read as different speakers;
 * - `hidden`: a sentence involved is hidden by the current filter;
 * - `review`: either sentence still waits for its speaker to be confirmed;
 * - `locked`: the editor takes no structural edit now (a commit, discard or conflict);
 * - `last`: the removal would leave the draft without any sentence.
 */
export type MergeRefusal = "edge" | "chapter" | "speaker" | "hidden" | "review" | "locked" | "chapters" | "last";

/**
 * `ok`: the new items and where the caret goes, by sentence key and UTF-16 offset into its text.
 * The key is the sentence's id, or its positional handle `new-<index>` when it has none, as the
 * editor keys rows.
 */
export type MergeResult<S> = { kind: "ok"; items: S[]; focus: { key: string; caret: number } } | { kind: "refused"; reason: MergeRefusal } | { kind: "noop" };

export interface MergeContext {
  /**
   * Whether text is joined as in a revision with paragraph marks (see `readingSeparator`). It
   * follows the draft's own base revision, not the draft's marks: that is how a commit decides.
   */
  joinMarked: boolean;
  /** Indices of the sentences a chapter starts at; `undefined` = the chapters were not read successfully. */
  chapterStarts: ReadonlySet<number> | undefined;
  /** Indices the current filter shows; `undefined` = no filter. */
  visible: ReadonlySet<number> | undefined;
  /** The effective speaker of the sentence at an index (`null` = unassigned). */
  speakerOf: (index: number) => string | null;
  locked: boolean;
}

const keyOf = (item: MergeItem, index: number): string => item.id ?? `new-${index}`;

const shown = (ctx: MergeContext, index: number): boolean => ctx.visible === undefined || ctx.visible.has(index);

/** Whether a line has no text a reader would see. */
export function isEmptySentence(item: { text: string }): boolean {
  return item.text.trim() === "";
}

/**
 * Whether the sentences at `left` and `left + 1` may be joined. Reasons that no retry can change
 * come before `chapters`, so the user is not sent to retry the chapters for a merge that would
 * be refused anyway.
 */
export function mergeEligibility(items: readonly MergeItem[], left: number, ctx: MergeContext): "ok" | MergeRefusal {
  if (ctx.locked) return "locked";
  const a = items[left];
  const b = items[left + 1];
  if (!Number.isInteger(left) || left < 0 || a === undefined || b === undefined) return "edge";
  if (!shown(ctx, left) || !shown(ctx, left + 1)) return "hidden";
  if (a.speakerReview === "needs_review" || b.speakerReview === "needs_review") return "review";
  if (ctx.speakerOf(left) !== ctx.speakerOf(left + 1)) return "speaker";
  if (ctx.chapterStarts === undefined) return "chapters";
  if (ctx.chapterStarts.has(left + 1)) return "chapter";
  return "ok";
}

/**
 * Joins the sentence at `left + 1` into the one at `left`. The text is joined by the reading
 * rules, the whitespace at the seam dropped; the result starts where the left sentence starts
 * and ends at the later of the two ends (sentences may overlap); sources are both in order,
 * each once; the speaker, review mark and id are the left sentence's. When the right sentence
 * opened a paragraph that the left one did not, the sentence after it opens that paragraph
 * instead, so the rest of it does not run into the paragraph before. The caret goes to the seam.
 */
export function mergeAdjacent<S extends MergeItem>(items: readonly S[], left: number, ctx: MergeContext): MergeResult<S> {
  const eligibility = mergeEligibility(items, left, ctx);
  if (eligibility !== "ok") return { kind: "refused", reason: eligibility };
  const a = items[left] as S;
  const b = items[left + 1] as S;
  const head = a.text.trimEnd();
  const tail = b.text.trimStart();
  const separator = readingSeparator(head, tail, ctx.joinMarked);
  const merged = {
    ...a,
    endMs: Math.max(a.endMs, b.endMs),
    text: `${head}${separator}${tail}`,
    sourceSegmentIds: [...new Set([...a.sourceSegmentIds, ...b.sourceSegmentIds])],
  } as S;
  const next = [...items];
  next.splice(left, 2, merged);
  const after = next[left + 1];
  if (hasExplicitParagraphs(items) && b.paragraphStart === true && a.paragraphStart !== true && after !== undefined && after.paragraphStart !== true) {
    next[left + 1] = { ...after, paragraphStart: true };
  }
  return { kind: "ok", items: next, focus: { key: keyOf(merged, left), caret: head.length + separator.length } };
}

/**
 * Drops the lines at `indices`, each of which must be empty (blank after trimming), by the
 * paragraph rules of deleting sentences. Nothing to drop is a no-op; a line with text, a hidden
 * line, or dropping every sentence refuses the whole batch rather than keeping some line back
 * silently. The caret goes to the end of the nearest kept sentence on screen before the first
 * dropped line, else to the start of the nearest one after it.
 */
export function removeEmptySentences<S extends MergeItem>(items: readonly S[], indices: Iterable<number>, ctx: MergeContext): MergeResult<S> {
  if (ctx.locked) return { kind: "refused", reason: "locked" };
  const remove = new Set(indices);
  if (remove.size === 0) return { kind: "noop" };
  for (const index of remove) {
    const item = items[index];
    if (!Number.isInteger(index) || item === undefined || !isEmptySentence(item)) return { kind: "refused", reason: "edge" };
  }
  for (const index of remove) {
    if (!shown(ctx, index)) return { kind: "refused", reason: "hidden" };
  }
  if (remove.size >= items.length) return { kind: "refused", reason: "last" };
  const next = removeSentencesWithParagraphs(items, remove);
  const first = Math.min(...remove);
  const kept = (index: number): boolean => !remove.has(index);
  // Where a kept original index lands once the removed lines before it are gone.
  const landing = (index: number): number => index - [...remove].filter((at) => at < index).length;
  const pick = (from: number, step: 1 | -1, onScreen: boolean): number | undefined => {
    for (let index = from; index >= 0 && index < items.length; index += step) {
      if (kept(index) && (!onScreen || shown(ctx, index))) return index;
    }
    return undefined;
  };
  // At least one sentence is kept, so one of these finds it; `true` = the caret at its end.
  const [target, atEnd] = (
    [
      [pick(first - 1, -1, true), true],
      [pick(first + 1, 1, true), false],
      [pick(first - 1, -1, false), true],
      [pick(first + 1, 1, false), false],
    ] as const
  ).find(([index]) => index !== undefined) as readonly [number, boolean];
  const at = landing(target);
  const item = next[at] as S;
  return { kind: "ok", items: next, focus: { key: keyOf(item, at), caret: atEnd ? item.text.length : 0 } };
}
