import type { TFunction } from "i18next";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type FocusEvent, type ReactNode, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { DRAFT_BATCH_UNDO_DEPTH } from "../../../shared/defaults.ts";
import type { SpeakerDto } from "../../../shared/dto/speaker.ts";
import { hasExplicitParagraphs, splitSentenceWithParagraphs } from "../../../shared/paragraph-marks.ts";
import type { AlignResult } from "../../../shared/speaker-align.ts";
import type { SpeakerReviewState } from "../../../shared/speakers.ts";
import { useOptionalPlayerController } from "../../player/player-controller.tsx";
import type { SentenceEditorHandle } from "./sentence-editor.tsx";
import {
  applyAlignment,
  assignSpeaker,
  draftKey,
  effectiveSpeakers,
  FILTER_ALL,
  filterVisible,
  mergeSpeaker,
  splitSegment,
  visibleRange,
  type BaseSpeakers,
  type DraftSegment,
  type SpeakerFilter,
  type SplitRequest,
} from "./speaker-draft.ts";
import { NamingStore, NewSpeakerNaming } from "./speakers/new-speaker.tsx";
import { useCreateSpeaker, useSpeakers } from "./speakers/speaker-data.ts";

/** What one sentence's speaker column shows. */
export interface LeadView {
  speakerId: string | null;
  review: SpeakerReviewState | undefined;
  /** Shown with its name: the first of the sentences on screen that belong to one speaker. */
  showName: boolean;
  selected: boolean;
  /** The one speaker column in the tab order; the others are reached with the arrow keys. */
  tabbable: boolean;
}

const sameView = (a: LeadView, b: LeadView): boolean =>
  a.speakerId === b.speakerId && a.review === b.review && a.showName === b.showName && a.selected === b.selected && a.tabbable === b.tabbable;

/**
 * The speaker columns of every sentence, computed together. A row whose view did not change
 * is the same object as before, so only the columns that did change re-render.
 */
export function leadViews(
  segments: readonly DraftSegment[],
  resolved: ReadonlyArray<string | null>,
  selected: ReadonlySet<string>,
  active: number | undefined,
  visible: ReadonlySet<number> | undefined,
  previous: readonly LeadView[],
): LeadView[] {
  const shows = (index: number): boolean => visible === undefined || visible.has(index);
  let first: number | undefined;
  for (let index = 0; index < segments.length; index += 1) {
    if (shows(index)) {
      first = index;
      break;
    }
  }
  const tabStop = active !== undefined && shows(active) ? active : first;
  const views: LeadView[] = new Array<LeadView>(segments.length);
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] as DraftSegment;
    const speakerId = resolved[index] ?? null;
    const view: LeadView = {
      speakerId,
      review: segment.speakerReview,
      // Stretches are read among the sentences on screen: a hidden one in between ends them.
      showName: index === 0 || !shows(index - 1) || resolved[index - 1] !== speakerId,
      selected: selected.has(draftKey(segment, index)),
      tabbable: index === tabStop,
    };
    const before = previous[index];
    views[index] = before !== undefined && sameView(before, view) ? before : view;
  }
  return views;
}

/** The columns' views, which each column subscribes to for its own row. */
export class LeadStore {
  private views: readonly LeadView[] = [];
  private readonly listeners = new Set<() => void>();

  current = (): readonly LeadView[] => this.views;

  at = (index: number): LeadView | undefined => this.views[index];

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  set(next: readonly LeadView[]): void {
    if (next.length === this.views.length && next.every((view, index) => view === this.views[index])) return;
    this.views = next;
    for (const listener of [...this.listeners]) listener();
  }
}

/**
 * Asks one sentence's speaker column to open its menu. Every column reads the request, and only
 * the one it names sees a value change, so a request renders that column alone.
 */
export class MenuSignal {
  private target: number | undefined;
  private nonce = 0;
  private readonly listeners = new Set<() => void>();

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** A number that changes with every request for this column; 0 when none is waiting. */
  nonceFor = (index: number): number => (this.target === index ? this.nonce : 0);

  request(index: number): void {
    this.target = index;
    this.nonce += 1;
    this.emit();
  }

  /** The column took the request: a later remount must not open the menu again. */
  consume(index: number): void {
    if (this.target !== index) return;
    this.target = undefined;
    this.emit();
  }

  private emit(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

/**
 * The speakers numbered in the menu and on the keys `1`–`9`, kept stable for the whole editing
 * session: the order is fixed by ordinal when the speakers are first known, and a speaker that
 * becomes eligible later (newly created, or first given a sentence) is only appended. A speaker
 * leaves only when it is no longer offered at all (deleted). Returns `previous` itself when
 * nothing changes.
 */
export function nextRoster(previous: readonly string[], offered: readonly SpeakerDto[], eligible: (speaker: SpeakerDto) => boolean): readonly string[] {
  const present = new Set(offered.map((speaker) => speaker.id));
  const kept = previous.filter((id) => present.has(id));
  const known = new Set(kept);
  const added = offered
    .filter((speaker) => !known.has(speaker.id) && eligible(speaker))
    .sort((a, b) => a.ordinal - b.ordinal)
    .map((speaker) => speaker.id);
  if (added.length === 0 && kept.length === previous.length) return previous;
  return [...kept, ...added];
}

/** How many sentences name a speaker that is not in `known`: a speaker deleted, here or in another window. */
export function countMissingSpeakers(resolved: ReadonlyArray<string | null>, known: { has(id: string): boolean }): number {
  let count = 0;
  for (const id of resolved) if (id !== null && !known.has(id)) count += 1;
  return count;
}

/** How far a change of speaker made from one sentence's menu reaches. */
export type ScopeMode = "sentence" | "rest" | "run";

/** The sentences one change of speaker applies to, by key so it survives edits made meanwhile. */
export interface LeadScope {
  /** `rest`: from this sentence to the end of its turn; `run`: the whole turn. */
  kind: "sentence" | "rest" | "run" | "selection";
  keys: string[];
  /** The sentence whose column the change was made from; focus stays there. */
  origin: number;
  /** The one speaker all of them have now (`null` = unassigned); `undefined` when they differ. */
  common: string | null | undefined;
  /** Where the first of them starts and the last ends, in media ms. */
  startMs: number;
  endMs: number;
}

/** What the sentence's own speaker column and split control may ask the editor to do. */
export interface SpeakerEditingActions {
  /**
   * The sentences a change made from this one covers: the selection it is in, else only
   * itself. Asked for explicitly in the menu, `mode: "run"` is its turn (the neighbours of the
   * same speaker that are on screen) and `mode: "rest"` that turn from this sentence on.
   */
  scope(index: number, mode?: ScopeMode): LeadScope;
  assign(scope: LeadScope, speakerId: string | null): void;
  /**
   * Creates an unnamed speaker, gives it the scope and, once the focus is back on the column,
   * opens the naming popover there. If the assignment does not happen (the editor is busy), the
   * speaker stays, unused.
   */
  createAndAssign(scope: LeadScope): void;
  /** A click on the column: with Shift it selects the range from the last one; otherwise it leaves the selection unless it is in it. */
  pointer(index: number, shift: boolean): void;
  /** Shift+arrow: grows or shrinks the selection by one sentence on screen. */
  extend(index: number, delta: 1 | -1): void;
  clearSelection(): void;
  hasSelection(): boolean;
  /** Moves keyboard focus to the column of the next sentence on screen. */
  moveFocus(index: number, delta: 1 | -1): void;
  /** What splitting a sentence knows beyond its text: where the recognizer heard a change, the playhead, who the neighbours are. */
  splitContext(index: number): { changeAtMs: number | undefined; playheadMs: number | undefined; currentSpeakerId: string | null; nextSpeakerId: string | null };
  /**
   * Cuts the sentence in two (see `splitSegment`). `paragraph.rightStarts` makes the right half
   * open a paragraph; a draft without explicit paragraphs is first given them by
   * `paragraph.materialize`, which must then be passed. Without `paragraph` the right half stays
   * in the left half's paragraph.
   */
  split(index: number, request: Omit<SplitRequest, "newId">, paragraph?: SplitParagraph): boolean;
}

/** How a split treats paragraphs: whether the right half opens one, and how a draft gets explicit paragraphs first. */
export interface SplitParagraph {
  rightStarts: boolean;
  materialize?: (segments: readonly DraftSegment[]) => DraftSegment[];
}

export interface SpeakerEditing {
  contentId: string;
  t: TFunction;
  store: LeadStore;
  speakers: ReadonlyMap<string, SpeakerDto>;
  /** The numbered roster (see `nextRoster`): numbered in the menu, `1`–`9` on the keyboard. */
  current: readonly SpeakerDto[];
  /** The other speakers on offer: one step further away, in the menu's 「更多发言人」. */
  others: readonly SpeakerDto[];
  actions: SpeakerEditingActions;
  /** Requests for a column to open its menu. */
  menus: MenuSignal;
  /** The naming popover of a speaker just created from a column. */
  naming: NamingStore;
  /** The speaker column of the sentence with this draft key, when it is in the DOM. */
  leadOf: (key: string) => HTMLElement | null;
}

const EditingContext = createContext<SpeakerEditing | undefined>(undefined);

/** Gives the columns their editing context; also holds the editor's single naming popover. */
export function SpeakerEditingProvider(props: { value: SpeakerEditing; children: ReactNode }) {
  return (
    <EditingContext.Provider value={props.value}>
      {props.children}
      <NewSpeakerNaming contentId={props.value.contentId} store={props.value.naming} anchorOf={props.value.leadOf} />
    </EditingContext.Provider>
  );
}

export function useSpeakerEditingContext(): SpeakerEditing {
  const value = useContext(EditingContext);
  if (value === undefined) throw new Error("SpeakerEditingProvider missing");
  return value;
}

interface Selection {
  keys: ReadonlySet<string>;
  /** The end that stays when the range is extended. */
  anchor: string | undefined;
  /** The end that moves. */
  head: string | undefined;
}

const NO_KEYS: ReadonlySet<string> = new Set();
const NO_SELECTION: Selection = { keys: NO_KEYS, anchor: undefined, head: undefined };

const NO_SUBSCRIPTION = (): (() => void) => () => undefined;

/** The playback position, following the player; `undefined` when the page has no player or it cannot tell. */
export function useEditingPlayhead(): number | undefined {
  const player = useOptionalPlayerController();
  // A new function per render would resubscribe on every render.
  const subscribe = useCallback((listener: () => void) => (player === undefined ? NO_SUBSCRIPTION() : player.subscribe(listener)), [player]);
  return useSyncExternalStore(subscribe, () => player?.currentTimeMs());
}

/** A client-side id for a sentence the editor creates or loads without one; a commit gives every sentence a new id anyway. */
export const newSentenceId = (): string => crypto.randomUUID();

/**
 * Speaker editing of the transcript draft: who each sentence reads as, the speaker columns'
 * state and the changes they make, the filter, the selection, splitting a sentence between
 * two speakers and merging two speakers. Every change goes through the editor's undoable
 * batch, so one undo takes back one gesture.
 */
export function useSpeakerEditing(args: {
  contentId: string;
  segments: readonly DraftSegment[];
  baseSpeakers: BaseSpeakers | undefined;
  speakers: readonly SpeakerDto[];
  handleRef: RefObject<SentenceEditorHandle<DraftSegment> | null>;
}) {
  const { t } = useTranslation();
  const { contentId, segments, baseSpeakers, speakers, handleRef } = args;
  const create = useCreateSpeaker(contentId);
  // Read here only to know whether the list has arrived: before that, every speaker would look
  // deleted and the roster would be fixed on nobody.
  const listed = useSpeakers(contentId).data !== undefined;
  const player = useOptionalPlayerController();
  const [store] = useState(() => new LeadStore());
  const [menus] = useState(() => new MenuSignal());
  const [naming] = useState(() => new NamingStore());
  const [filter, setFilterState] = useState<SpeakerFilter>(FILTER_ALL);
  const [changedKeys, setChangedKeys] = useState<ReadonlySet<string>>(NO_KEYS);
  const [selection, setSelection] = useState<Selection>(NO_SELECTION);
  const [active, setActive] = useState<number | undefined>(undefined);
  const [summary, setSummary] = useState<{ auto: number; needsReview: number; unassigned: number } | undefined>(undefined);
  const wrapper = useRef<HTMLDivElement>(null);
  const leadAt = useCallback((index: number): HTMLElement | null => wrapper.current?.querySelector<HTMLElement>(`[data-sentence-index="${index}"] [data-speaker-lead]`) ?? null, []);
  /** Where the recognizer heard the speaker change inside a sentence needing review, by sentence key. */
  const changeAt = useRef(new Map<string, number>());
  /** The draft before the last application of speakers: getting it back by undo ends that application's filters. */
  const appliedFrom = useRef<readonly DraftSegment[] | undefined>(undefined);
  /**
   * Keys a merge added to `changedKeys`, with the draft before that merge: getting that draft back
   * by undo takes the key out again, so the sentence kept counts as it did before.
   */
  const mergeMarks = useRef<ReadonlyArray<{ before: readonly DraftSegment[]; key: string }>>([]);
  /** Where focus goes once the draft this change produced is on screen: a hidden row would drop it. */
  const pendingFocus = useRef<{ next: readonly DraftSegment[]; target: { lead: number } | { sentence: string } } | undefined>(undefined);
  /** A speaker created from a column, to be named once the draft that assigns it is on screen and the focus is back. */
  const pendingNaming = useRef<{ next: readonly DraftSegment[]; speaker: SpeakerDto } | undefined>(undefined);
  /** The speakers the list held when it first arrived; any other one is new in this session. */
  const initialIds = useRef<ReadonlySet<string> | undefined>(undefined);
  const roster = useRef<readonly string[]>([]);

  const resolved = useMemo(() => effectiveSpeakers(segments, baseSpeakers), [segments, baseSpeakers]);
  const visible = useMemo(() => filterVisible(segments, resolved, filter, changedKeys), [segments, resolved, filter, changedKeys]);

  const latest = useRef({ segments, resolved, visible, selection, active, create, changedKeys });
  latest.current = { segments, resolved, visible, selection, active, create, changedKeys };

  // Undoing the application of speakers puts the earlier draft back as the very same array.
  useEffect(() => {
    if (appliedFrom.current !== undefined && segments === appliedFrom.current) {
      appliedFrom.current = undefined;
      changeAt.current = new Map();
      setChangedKeys(NO_KEYS);
      setSummary(undefined);
      setFilterState((now) => (now.kind === "changed" || now.kind === "review" ? FILTER_ALL : now));
    }
    const undone = mergeMarks.current.filter((mark) => mark.before === segments);
    if (undone.length > 0) {
      mergeMarks.current = mergeMarks.current.filter((mark) => mark.before !== segments);
      setChangedKeys((keys) => {
        const next = new Set(keys);
        for (const mark of undone) next.delete(mark.key);
        return next;
      });
    }
  }, [segments]);

  useLayoutEffect(() => {
    store.set(leadViews(segments, resolved, selection.keys, active, visible, store.current()));
  }, [store, segments, resolved, selection.keys, active, visible]);

  // Who is used, as a string: typing changes `resolved` on every key, but the lists below, and
  // the context built from them, must keep their identity then or every column renders again.
  const usedSignature = useMemo(() => [...new Set(resolved.filter((id): id is string => id !== null))].sort().join("\n"), [resolved]);
  const used = useMemo(() => new Set(usedSignature === "" ? [] : usedSignature.split("\n")), [usedSignature]);
  const speakerMap = useMemo(() => new Map(speakers.map((speaker) => [speaker.id, speaker])), [speakers]);
  /** The speakers as listed now, for actions run later; `undefined` until the list has arrived. */
  const known = useRef<ReadonlyMap<string, SpeakerDto> | undefined>(undefined);
  known.current = listed ? speakerMap : undefined;
  const drafted = useMemo(() => speakers.filter((speaker) => used.has(speaker.id)), [speakers, used]);
  // Speakers only comparison transcriptions name belong to the comparison view: no picker or
  // roster here offers them, unless the draft itself already names one.
  const offered = useMemo(() => speakers.filter((speaker) => speaker.comparisonOnly !== true || used.has(speaker.id)), [speakers, used]);
  const rest = useMemo(() => offered.filter((speaker) => !used.has(speaker.id)), [offered, used]);
  // The numbered speakers are those somebody uses (the draft or any version), so numbers stay
  // put when a speaker's last sentence moves; the unused ones are one step further away.
  if (listed && initialIds.current === undefined) initialIds.current = new Set(speakers.map((speaker) => speaker.id));
  // Eligible for a number: somebody uses it (the draft or any version), so numbers stay put when
  // a speaker's last sentence moves; or it appeared during this session. Computing the roster
  // only extends the ref, so a repeated render gives the same answer.
  const rosterIds = useMemo(() => {
    const initial = initialIds.current;
    if (initial === undefined) return roster.current;
    roster.current = nextRoster(roster.current, offered, (speaker) => speaker.used || used.has(speaker.id) || !initial.has(speaker.id));
    return roster.current;
  }, [offered, used, listed]);
  const current = useMemo(() => rosterIds.flatMap((id) => speakerMap.get(id) ?? []), [rosterIds, speakerMap]);
  const others = useMemo(() => {
    const numbered = new Set(rosterIds);
    return offered.filter((speaker) => !numbered.has(speaker.id));
  }, [offered, rosterIds]);
  // Sentences naming a speaker the list no longer has; nothing is missing before the list arrives.
  const missingIds = useMemo(() => (listed ? [...used].filter((id) => !speakerMap.has(id)) : []), [listed, used, speakerMap]);
  const missingCount = useMemo(() => (missingIds.length === 0 ? 0 : countMissingSpeakers(resolved, speakerMap)), [missingIds, resolved, speakerMap]);

  const actions = useMemo<SpeakerEditingActions>(() => {
    const now = () => latest.current;
    const keyAt = (index: number): string => draftKey(now().segments[index] as DraftSegment, index);
    const indexOfKey = (key: string): number => now().segments.findIndex((segment, index) => draftKey(segment, index) === key);
    const indicesOf = (keys: readonly string[]): number[] => {
      const wanted = new Set(keys);
      const indices: number[] = [];
      now().segments.forEach((segment, index) => {
        if (wanted.has(draftKey(segment, index))) indices.push(index);
      });
      return indices;
    };
    const batch = (next: readonly DraftSegment[], label: string): void => {
      handleRef.current?.applyBatch(next, label);
    };
    /** The nearest sentence on screen in a direction from `index`. */
    const neighbour = (index: number, delta: 1 | -1): number | undefined => {
      const { segments: all, visible: shown } = now();
      for (let at = index + delta; at >= 0 && at < all.length; at += delta) {
        if (shown === undefined || shown.has(at)) return at;
      }
      return undefined;
    };
    const focusLead = (index: number): void => {
      leadAt(index)?.focus();
    };
    /**
     * Gives the scope the speaker as one undoable step. `created` asks for the speaker to be
     * named once that step is on screen; it is noted before the step is applied, since the
     * editor may render it at once.
     */
    const assign = (scope: LeadScope, speakerId: string | null, created?: SpeakerDto, takeFocus = true): void => {
      const indices = indicesOf(scope.keys);
      const next = assignSpeaker(now().segments, indices, speakerId);
      if (next === now().segments) return;
      pendingFocus.current = takeFocus ? { next, target: { lead: scope.origin } } : undefined;
      pendingNaming.current = created === undefined ? undefined : { next, speaker: created };
      batch(next, t("speakerEditor.undo.assign", { count: indices.length }));
    };
    return {
      scope(index, mode) {
        const { segments: all, resolved: speakersOf, selection: picked, visible: shown } = now();
        const key = keyAt(index);
        const onScreen = (at: number): boolean => shown === undefined || shown.has(at);
        const commonOf = (indices: readonly number[]): string | null | undefined => {
          const first = speakersOf[indices[0] ?? index] ?? null;
          return indices.every((at) => (speakersOf[at] ?? null) === first) ? first : undefined;
        };
        const spanOf = (from: number, to: number): { startMs: number; endMs: number } => ({ startMs: all[from]?.startMs ?? 0, endMs: all[to]?.endMs ?? 0 });
        if (picked.keys.size > 1 && picked.keys.has(key)) {
          // Only what is on screen: a selection can outlive the change that took rows off it.
          const indices = all.flatMap((segment, at) => (onScreen(at) && picked.keys.has(draftKey(segment, at)) ? [at] : []));
          return { kind: "selection", keys: indices.map(keyAt), origin: index, common: commonOf(indices), ...spanOf(indices[0] ?? index, indices.at(-1) ?? index) };
        }
        if (mode === "run" || mode === "rest") {
          // A turn is the neighbours of one speaker that are on screen, no hidden sentence in between.
          const speaker = speakersOf[index] ?? null;
          let start = index;
          let end = index;
          if (mode === "run") while (start > 0 && onScreen(start - 1) && (speakersOf[start - 1] ?? null) === speaker) start -= 1;
          while (end < all.length - 1 && onScreen(end + 1) && (speakersOf[end + 1] ?? null) === speaker) end += 1;
          if (end > start) {
            const indices = Array.from({ length: end - start + 1 }, (_, at) => start + at);
            return { kind: mode, keys: indices.map(keyAt), origin: index, common: speaker, ...spanOf(start, end) };
          }
        }
        return { kind: "sentence", keys: [key], origin: index, common: speakersOf[index] ?? null, ...spanOf(index, index) };
      },
      assign(scope, speakerId) {
        assign(scope, speakerId);
      },
      createAndAssign(scope) {
        // The sentence asked from, by key: rows above it may be split or deleted while the
        // creation is under way.
        const originKey = keyAt(scope.origin);
        void (async () => {
          let speaker: SpeakerDto;
          try {
            // The creation puts the speaker into the cached list, so the column can name it at once.
            speaker = await now().create.mutateAsync({});
          } catch {
            // The failure is shown by the editor's notices (`createError`).
            return;
          }
          const origin = indexOfKey(originKey);
          // Someone typing elsewhere by now keeps their focus: the speaker is assigned, unnamed,
          // and can be named in the panel later.
          const active = document.activeElement;
          const typing = active instanceof HTMLElement && (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement || active.isContentEditable);
          assign({ ...scope, origin: origin >= 0 ? origin : scope.origin }, speaker.id, typing ? undefined : speaker, !typing);
        })();
      },
      pointer(index, shift) {
        const { selection: picked, active: last } = now();
        const key = keyAt(index);
        if (shift) {
          const anchorIndex = picked.anchor === undefined ? (last ?? index) : indexOfKey(picked.anchor);
          const range = visibleRange(anchorIndex < 0 ? index : anchorIndex, index, now().visible, now().segments.length);
          setSelection({ keys: new Set(range.map(keyAt)), anchor: keyAt(anchorIndex < 0 ? index : anchorIndex), head: key });
        } else if (!picked.keys.has(key)) {
          setSelection({ keys: NO_KEYS, anchor: key, head: key });
        }
      },
      extend(index, delta) {
        const { selection: picked } = now();
        const anchorIndex = picked.keys.size > 0 && picked.anchor !== undefined ? indexOfKey(picked.anchor) : -1;
        const anchor = anchorIndex < 0 ? index : anchorIndex;
        const headIndex = picked.keys.size > 0 && picked.head !== undefined ? indexOfKey(picked.head) : index;
        const next = neighbour(headIndex < 0 ? index : headIndex, delta);
        if (next === undefined) return;
        setSelection({ keys: new Set(visibleRange(anchor, next, now().visible, now().segments.length).map(keyAt)), anchor: keyAt(anchor), head: keyAt(next) });
        focusLead(next);
      },
      clearSelection: () => setSelection(NO_SELECTION),
      hasSelection: () => now().selection.keys.size > 0,
      moveFocus(index, delta) {
        const next = neighbour(index, delta);
        if (next !== undefined) focusLead(next);
      },
      splitContext(index) {
        const { resolved: speakersOf, segments: all } = now();
        return {
          // The recognizer's change point belongs to a sentence still waiting for review; one
          // that was confirmed, or a draft loaded afresh, has none.
          changeAtMs: all[index]?.speakerReview === "needs_review" ? changeAt.current.get(keyAt(index)) : undefined,
          playheadMs: player?.currentTimeMs(),
          currentSpeakerId: speakersOf[index] ?? null,
          nextSpeakerId: speakersOf[index + 1] ?? null,
        };
      },
      split(index, request, paragraph) {
        const explicit = hasExplicitParagraphs(now().segments);
        // Opening a paragraph at the right half needs explicit paragraphs; without a way to give
        // the draft them, the split keeps the right half in its paragraph rather than failing.
        const rightStarts = paragraph?.rightStarts === true && (explicit || paragraph.materialize !== undefined);
        const from = rightStarts && !explicit && paragraph?.materialize !== undefined ? paragraph.materialize(now().segments) : now().segments;
        const cut = splitSegment(from, index, { ...request, newId: newSentenceId });
        if (cut === undefined) return false;
        const done = { ...cut, segments: splitSentenceWithParagraphs(cut.segments, index, rightStarts) };
        const original = keyAt(index);
        changeAt.current.delete(original);
        // Both halves are what the application of speakers changed, if the sentence was.
        setChangedKeys((keys) => (keys.has(original) ? new Set([...keys, done.rightKey]) : keys));
        pendingFocus.current = { next: done.segments, target: { sentence: done.rightKey } };
        batch(done.segments, t("speakerEditor.undo.split"));
        return true;
      },
    };
  }, [handleRef, leadAt, player, t]);

  const leadOf = useCallback(
    (key: string): HTMLElement | null => {
      const index = latest.current.segments.findIndex((segment, at) => draftKey(segment, at) === key);
      return index < 0 ? null : leadAt(index);
    },
    [leadAt],
  );

  // Focus follows a change that took the focused row off the screen (a filter) or made a new one.
  useEffect(() => {
    const pending = pendingFocus.current;
    if (pending === undefined || segments !== pending.next) return;
    pendingFocus.current = undefined;
    if ("sentence" in pending.target) {
      const at = segments.findIndex((segment, index) => draftKey(segment, index) === (pending.target as { sentence: string }).sentence);
      if (at >= 0) handleRef.current?.focusSentence(at);
      return;
    }
    const from = pending.target.lead;
    let target: number | undefined;
    for (let index = from; index < segments.length && target === undefined; index += 1) {
      if (visible === undefined || visible.has(index)) target = index;
    }
    for (let index = from - 1; index >= 0 && target === undefined; index -= 1) {
      if (visible === undefined || visible.has(index)) target = index;
    }
    const named = pendingNaming.current;
    pendingNaming.current = undefined;
    if (target === undefined) return;
    const lead = leadAt(target);
    if (lead === null) return;
    if (document.activeElement !== lead) lead.focus();
    // Named beside the column the focus is on: the assigned row itself, or its nearest neighbour
    // on screen when a filter took that row away.
    if (named === undefined || named.next !== segments) return;
    const anchorKey = draftKey(segments[target] as DraftSegment, target);
    // The menu that asked for the speaker hands the focus back to its column on a timer of its
    // own; opening the popover before that would see the focus leave it, which closes it.
    window.setTimeout(() => {
      const column = leadOf(anchorKey);
      if (column === null) return;
      if (document.activeElement !== column) column.focus();
      naming.open({ speakerId: named.speaker.id, ordinal: named.speaker.ordinal, anchorKey });
    }, 0);
  }, [segments, visible, handleRef, leadAt, leadOf, naming]);

  const contextValue = useMemo<SpeakerEditing>(
    () => ({ contentId, t, store, speakers: speakerMap, current, others, actions, menus, naming, leadOf }),
    [contentId, t, store, speakerMap, current, others, actions, menus, naming, leadOf],
  );

  /**
   * Opens the speaker menu of a sentence, as a click on its column would, with the focus on
   * that column. Does nothing for a sentence a filter hides or whose column is not shown.
   */
  const openMenuAt = useCallback(
    (index: number): void => {
      const shown = latest.current.visible;
      if (shown !== undefined && !shown.has(index)) return;
      const lead = leadAt(index);
      if (lead === null) return;
      lead.scrollIntoView?.({ block: "nearest" });
      lead.focus({ preventScroll: true });
      menus.request(index);
    },
    [leadAt, menus],
  );

  /** Makes every sentence naming a speaker that no longer exists unassigned, as one undoable step; returns how many. */
  const unassignMissing = useCallback((): number => {
    const { segments: all, resolved: speakersOf } = latest.current;
    const list = known.current;
    if (list === undefined) return 0;
    const indices = speakersOf.flatMap((id, index) => (id !== null && !list.has(id) ? [index] : []));
    if (indices.length === 0) return 0;
    handleRef.current?.applyBatch(assignSpeaker(all, indices, null), t("speakerEditor.undo.unassignMissing", { count: indices.length }));
    return indices.length;
  }, [handleRef, t]);

  const onFocus = useCallback((event: FocusEvent<HTMLDivElement>) => {
    const row = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-sentence-index]") : null;
    const index = row === null ? Number.NaN : Number(row.dataset["sentenceIndex"]);
    if (Number.isInteger(index)) setActive(index);
  }, []);

  /** Gives every sentence of `from` to `to` as one undoable step. */
  const merge = useCallback(
    (from: string, to: string): void => {
      const { segments: all, resolved: speakersOf } = latest.current;
      const next = mergeSpeaker(all, speakersOf, from, to);
      if (next !== all) handleRef.current?.applyBatch(next, t("speakerEditor.undo.merge"));
    },
    [handleRef, t],
  );

  /** Writes an alignment (computed over this very draft) as one undoable step and filters to what needs confirming. */
  const applyAligned = useCallback(
    (alignment: AlignResult): boolean => {
      const { segments: all, resolved: speakersOf } = latest.current;
      if (alignment.sentences.length !== all.length) return false;
      const applied = applyAlignment(all, speakersOf, alignment.sentences);
      appliedFrom.current = all;
      mergeMarks.current = [];
      changeAt.current = applied.changeAt;
      setChangedKeys(applied.changedKeys);
      setSelection(NO_SELECTION);
      setFilterState(applied.reviewCount > 0 ? { kind: "review" } : FILTER_ALL);
      // What the draft now holds, so the line agrees with the filter's count.
      setSummary({ auto: applied.autoCount, needsReview: applied.reviewCount, unassigned: all.length - applied.autoCount - applied.reviewCount });
      handleRef.current?.applyBatch(applied.segments, t("speakerEditor.undo.apply"));
      return true;
    },
    [handleRef, t],
  );

  /**
   * Notes that the sentence `rightKey` is being joined into `leftKey` (which stays) in a step from
   * `before`: when the joined-away sentence was one the application of speakers changed, the one
   * kept counts as changed. The set only grows, so the joined-away key does no harm; the undo
   * that brings `before` back takes the added key out again.
   */
  const noteMerge = useCallback((before: readonly DraftSegment[], leftKey: string, rightKey: string): void => {
    const keys = latest.current.changedKeys;
    if (!keys.has(rightKey) || keys.has(leftKey)) return;
    mergeMarks.current = [...mergeMarks.current, { before, key: leftKey }].slice(-DRAFT_BATCH_UNDO_DEPTH);
    setChangedKeys(new Set([...keys, leftKey]));
  }, []);

  /** Choosing another set of sentences to show drops the selection: it could name sentences now out of sight. */
  const setFilter = useCallback((next: SpeakerFilter) => {
    setSelection(NO_SELECTION);
    setFilterState(next);
  }, []);
  const dismissSummary = useCallback(() => setSummary(undefined), []);

  return {
    resolved,
    visible,
    drafted,
    rest,
    filter,
    setFilter,
    changedKeys,
    selectedCount: selection.keys.size,
    clearSelection: actions.clearSelection,
    contextValue,
    wrapper,
    onFocus,
    merge,
    noteMerge,
    applyAligned,
    summary,
    dismissSummary,
    createError: create.error,
    openMenuAt,
    unassignMissing,
    /** How many sentences name a speaker the list no longer has (see `MissingSpeakerNotice`). */
    missingCount,
  };
}
