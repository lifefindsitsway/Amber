import { describe, expect, it } from "vitest";
import { isEmptySentence, mergeAdjacent, mergeEligibility, removeEmptySentences, type MergeContext, type MergeItem } from "../../src/shared/sentence-merge.ts";

interface Item extends MergeItem {
  id?: string;
  speakerId?: string | null;
}

const item = (id: string, startMs: number, endMs: number, text: string, extra: Partial<Item> = {}): Item => ({
  id,
  startMs,
  endMs,
  text,
  sourceSegmentIds: [id],
  ...extra,
});

/** A context that allows everything; tests narrow it. */
function ctx(overrides: Partial<MergeContext> = {}, items?: readonly Item[]): MergeContext {
  return {
    joinMarked: true,
    chapterStarts: new Set(),
    visible: undefined,
    speakerOf: (index) => (items?.[index]?.speakerId ?? null),
    locked: false,
    ...overrides,
  };
}

function ok<S>(result: ReturnType<typeof mergeAdjacent<S & MergeItem>>) {
  if (result.kind !== "ok") throw new Error(`expected ok, got ${JSON.stringify(result)}`);
  return result;
}

const join = (left: string, right: string, joinMarked: boolean): string =>
  ok(mergeAdjacent([item("a", 0, 1_000, left), item("b", 1_000, 2_000, right)], 0, ctx({ joinMarked }))).items[0]?.text ?? "";

describe("mergeAdjacent: text", () => {
  it("joins Chinese without a space in a marked draft, with one in an unmarked one", () => {
    expect(join("我们先看", "向量库", true)).toBe("我们先看向量库");
    expect(join("我们先看", "向量库", false)).toBe("我们先看 向量库");
  });

  it("joins after full-width punctuation without a space either way", () => {
    expect(join("先看向量库。", "再看重排序。", true)).toBe("先看向量库。再看重排序。");
    expect(join("先看向量库。", "再看重排序。", false)).toBe("先看向量库。再看重排序。");
  });

  it("joins English with a space either way", () => {
    expect(join("Let us look", "at the index.", true)).toBe("Let us look at the index.");
    expect(join("First.", "Second.", false)).toBe("First. Second.");
  });

  it("joins mixed Chinese and English with a space at a Latin edge", () => {
    expect(join("我们用", "RAG 来做", true)).toBe("我们用 RAG 来做");
    expect(join("This is RAG.", "接下来讲重排序", true)).toBe("This is RAG. 接下来讲重排序");
    expect(join("用的是向量库.", "然后重排", true)).toBe("用的是向量库.然后重排");
  });

  it("drops whitespace already at the seam instead of doubling it", () => {
    expect(join("Let us look ", " at the index.", true)).toBe("Let us look at the index.");
    expect(join("我们先看 ", "  向量库", true)).toBe("我们先看向量库");
  });

  it("keeps an Emoji at the seam whole", () => {
    expect(join("好的🎉", "继续", true)).toBe("好的🎉 继续");
    expect(join("好的", "🎉继续", false)).toBe("好的 🎉继续");
  });

  it("takes the other sentence's text alone when one side is empty or blank", () => {
    expect(join("先看向量库。", "", true)).toBe("先看向量库。");
    expect(join("先看向量库。", "   ", false)).toBe("先看向量库。");
    expect(join("", "再看重排序。", true)).toBe("再看重排序。");
  });
});

describe("mergeAdjacent: time, sources, speaker and id", () => {
  const timeOf = (a: [number, number], b: [number, number], left = 0) => {
    const items = [item("x", 0, 0, "零"), item("a", ...a, "甲"), item("b", ...b, "乙"), item("c", 9_000, 9_500, "丙")].slice(left === 0 ? 1 : 0);
    const merged = ok(mergeAdjacent(items, left, ctx())).items[left];
    return [merged?.startMs, merged?.endMs];
  };

  it("spans two back-to-back sentences", () => {
    expect(timeOf([1_000, 2_000], [2_000, 3_000])).toEqual([1_000, 3_000]);
  });

  it("covers the gap between two sentences apart", () => {
    expect(timeOf([1_000, 2_000], [6_000, 7_000])).toEqual([1_000, 7_000]);
  });

  it("keeps the later end when the two overlap, whichever ends later", () => {
    expect(timeOf([1_000, 3_000], [2_000, 2_500])).toEqual([1_000, 3_000]);
    expect(timeOf([1_000, 3_000], [2_000, 4_000])).toEqual([1_000, 4_000]);
  });

  it("leaves a following sentence that overlaps the result as it is", () => {
    const items = [item("a", 0, 1_000, "甲", { speakerId: "s1" }), item("b", 1_000, 3_000, "乙", { speakerId: "s1" }), item("c", 2_500, 4_000, "丙", { speakerId: "s2" })];
    const result = ok(mergeAdjacent(items, 0, ctx({}, items)));
    expect(result.items.map((at) => [at.startMs, at.endMs])).toEqual([
      [0, 3_000],
      [2_500, 4_000],
    ]);
    expect(result.items[1]).toBe(items[2]);
  });

  it("keeps the earliest start when the first sentence takes in the second", () => {
    const items = [item("a", 0, 1_000, ""), item("b", 1_200, 3_000, "乙")];
    const result = ok(mergeAdjacent(items, 0, ctx()));
    expect(result.items).toEqual([{ ...items[0], endMs: 3_000, text: "乙", sourceSegmentIds: ["a", "b"] }]);
    expect(result.focus).toEqual({ key: "a", caret: 0 });
  });

  it("names every source once, in order", () => {
    const items = [item("a", 0, 1_000, "甲", { sourceSegmentIds: ["s1", "s2"] }), item("b", 1_000, 2_000, "乙", { sourceSegmentIds: ["s2", "s3"] })];
    expect(ok(mergeAdjacent(items, 0, ctx())).items[0]?.sourceSegmentIds).toEqual(["s1", "s2", "s3"]);
    const none = [item("a", 0, 1_000, "甲", { sourceSegmentIds: [] }), item("b", 1_000, 2_000, "乙", { sourceSegmentIds: ["s3"] })];
    expect(ok(mergeAdjacent(none, 0, ctx())).items[0]?.sourceSegmentIds).toEqual(["s3"]);
  });

  it("keeps the left sentence's id, speaker and review mark; other sentences stay the same objects", () => {
    // The left states no speaker (read from its source), the right names the same one.
    const items = [
      item("z", 0, 500, "前"),
      item("a", 500, 1_000, "甲", { speakerReview: "auto" }),
      item("b", 1_000, 2_000, "乙", { speakerId: "s1" }),
      item("c", 2_000, 3_000, "丙"),
    ];
    const result = ok(mergeAdjacent(items, 1, ctx({ speakerOf: () => "s1" })));
    const merged = result.items[1];
    expect(merged?.id).toBe("a");
    expect("speakerId" in (merged ?? {})).toBe(false);
    expect(merged?.speakerReview).toBe("auto");
    expect(result.items).toHaveLength(3);
    expect(result.items[0]).toBe(items[0]);
    expect(result.items[2]).toBe(items[3]);
    // The input is not touched.
    expect(items).toHaveLength(4);
  });
});

describe("mergeAdjacent: paragraphs and focus", () => {
  const marked = (...starts: boolean[]): Item[] => starts.map((paragraphStart, index) => item(`k${index}`, index * 1_000, index * 1_000 + 1_000, `句${index}`, { paragraphStart }));
  const starts = (items: readonly Item[]) => items.map((at) => at.paragraphStart);

  it("hands a paragraph start of the right sentence on to the sentence after it", () => {
    const items = marked(true, false, true, false, false);
    const result = ok(mergeAdjacent(items, 1, ctx()));
    expect(starts(result.items)).toEqual([true, false, true, false]);
    expect(result.items[2]?.id).toBe("k3");
  });

  it("does not hand it on when the left sentence opens a paragraph too, or the next one already does", () => {
    expect(starts(ok(mergeAdjacent(marked(true, false, true, false), 0, ctx())).items)).toEqual([true, true, false]);
    expect(starts(ok(mergeAdjacent(marked(true, true, false), 0, ctx())).items)).toEqual([true, false]);
    const already = marked(true, false, true, true);
    const result = ok(mergeAdjacent(already, 1, ctx()));
    expect(starts(result.items)).toEqual([true, false, true]);
    expect(result.items[2]).toBe(already[3]);
  });

  it("drops a start at the very end with nothing to hand it to", () => {
    expect(starts(ok(mergeAdjacent(marked(true, false, true), 1, ctx())).items)).toEqual([true, false]);
  });

  it("leaves a draft without explicit paragraphs without them", () => {
    const items = [item("a", 0, 1_000, "甲"), item("b", 1_000, 2_000, "乙"), item("c", 2_000, 3_000, "丙")];
    expect(ok(mergeAdjacent(items, 0, ctx())).items.some((at) => "paragraphStart" in at)).toBe(false);
  });

  it("puts the caret at the seam: after the separator, or at the end of the left text when the right is empty", () => {
    const items = [item("a", 0, 1_000, "Let us look "), item("b", 1_000, 2_000, "at it")];
    const result = ok(mergeAdjacent(items, 0, ctx()));
    expect(result.focus).toEqual({ key: "a", caret: "Let us look ".length });
    expect(result.items[0]?.text.slice(result.focus.caret)).toBe("at it");
    const empty = ok(mergeAdjacent([item("a", 0, 1_000, "先看。"), item("b", 1_000, 2_000, "")], 0, ctx()));
    expect(empty.focus).toEqual({ key: "a", caret: 3 });
  });

  it("names a sentence without an id by its position, as the editor keys it", () => {
    const { id: _id, ...anonymous } = item("a", 0, 1_000, "甲");
    void _id;
    const result = ok(mergeAdjacent([item("z", 0, 0, "前"), anonymous, item("b", 1_000, 2_000, "乙")], 1, ctx()));
    expect(result.focus.key).toBe("new-1");
  });
});

describe("mergeEligibility and refusals", () => {
  const pair = (extra: [Partial<Item>, Partial<Item>] = [{}, {}]): Item[] => [item("a", 0, 1_000, "甲", extra[0]), item("b", 1_000, 2_000, "乙", extra[1])];

  it("allows two neighbours of one speaker, both shown, with no chapter between", () => {
    const items = pair([{ speakerId: "s1" }, { speakerId: "s1" }]);
    expect(mergeEligibility(items, 0, ctx({ visible: new Set([0, 1]) }, items))).toBe("ok");
  });

  it("edge: no sentence on one side", () => {
    const items = pair();
    expect(mergeEligibility(items, -1, ctx())).toBe("edge");
    expect(mergeEligibility(items, 1, ctx())).toBe("edge");
    expect(mergeEligibility(items.slice(0, 1), 0, ctx())).toBe("edge");
    expect(mergeAdjacent(items, 1, ctx())).toEqual({ kind: "refused", reason: "edge" });
  });

  it("chapter: the right sentence opens a chapter", () => {
    expect(mergeAdjacent(pair(), 0, ctx({ chapterStarts: new Set([1]) }))).toEqual({ kind: "refused", reason: "chapter" });
    // A chapter at the left sentence is no obstacle.
    expect(mergeEligibility(pair(), 0, ctx({ chapterStarts: new Set([0]) }))).toBe("ok");
  });

  it("chapters: the chapters were not read", () => {
    expect(mergeAdjacent(pair(), 0, ctx({ chapterStarts: undefined }))).toEqual({ kind: "refused", reason: "chapters" });
  });

  it("speaker: the two read as different speakers, unassigned included", () => {
    const items = pair([{ speakerId: "s1" }, { speakerId: "s2" }]);
    expect(mergeAdjacent(items, 0, ctx({}, items))).toEqual({ kind: "refused", reason: "speaker" });
    const unassigned = pair([{ speakerId: "s1" }, { speakerId: null }]);
    expect(mergeEligibility(unassigned, 0, ctx({}, unassigned))).toBe("speaker");
    // A speaker refusal is final: it comes before the chapters, which a retry could change.
    expect(mergeEligibility(items, 0, ctx({ chapterStarts: undefined }, items))).toBe("speaker");
  });

  it("hidden: either sentence is filtered away", () => {
    expect(mergeAdjacent(pair(), 0, ctx({ visible: new Set([1]) }))).toEqual({ kind: "refused", reason: "hidden" });
    expect(mergeEligibility(pair(), 0, ctx({ visible: new Set([0]) }))).toBe("hidden");
  });

  it("review: either sentence waits for its speaker to be confirmed", () => {
    expect(mergeAdjacent(pair([{ speakerReview: "needs_review" }, {}]), 0, ctx())).toEqual({ kind: "refused", reason: "review" });
    expect(mergeEligibility(pair([{}, { speakerReview: "needs_review" }]), 0, ctx())).toBe("review");
    expect(mergeEligibility(pair([{ speakerReview: "auto" }, {}]), 0, ctx())).toBe("ok");
  });

  it("locked: the editor takes no structural edit", () => {
    expect(mergeAdjacent(pair(), 0, ctx({ locked: true }))).toEqual({ kind: "refused", reason: "locked" });
  });
});

describe("removeEmptySentences", () => {
  const draft = (): Item[] => [
    item("a", 0, 1_000, "甲", { paragraphStart: true }),
    item("b", 1_000, 2_000, "", { paragraphStart: true }),
    item("c", 2_000, 3_000, "丙", { paragraphStart: false }),
    item("d", 3_000, 4_000, "  ", { paragraphStart: false }),
    item("e", 4_000, 5_000, "戊", { paragraphStart: false }),
  ];

  it("counts a blank line as empty", () => {
    expect(isEmptySentence({ text: " \n\t" })).toBe(true);
    expect(isEmptySentence({ text: " 。" })).toBe(false);
  });

  it("drops empty lines, handing a paragraph start on, and leaves everything else alone", () => {
    const items = draft();
    const result = removeEmptySentences(items, [1, 3], ctx());
    if (result.kind !== "ok") throw new Error(result.kind);
    expect(result.items.map((at) => [at.id, at.paragraphStart])).toEqual([
      ["a", true],
      ["c", true],
      ["e", false],
    ]);
    expect(result.items[0]).toBe(items[0]);
    expect(result.items[2]).toBe(items[4]);
    // Times and sources of the kept sentences do not change.
    expect(result.items[1]).toEqual({ ...items[2], paragraphStart: true });
  });

  it("puts the caret at the end of the sentence before, or at the start of the one after a first line", () => {
    const result = removeEmptySentences(draft(), [3], ctx());
    expect(result.kind === "ok" && result.focus).toEqual({ key: "c", caret: 1 });
    const first = removeEmptySentences([item("x", 0, 500, ""), ...draft()], [0], ctx());
    expect(first.kind === "ok" && first.focus).toEqual({ key: "a", caret: 0 });
  });

  it("puts the caret on a sentence on screen when a filter hides the one before", () => {
    const result = removeEmptySentences(draft(), [3], ctx({ visible: new Set([0, 3, 4]) }));
    expect(result.kind === "ok" && result.focus).toEqual({ key: "a", caret: 1 });
    const after = removeEmptySentences(draft(), [1], ctx({ visible: new Set([1, 2]) }));
    expect(after.kind === "ok" && after.focus).toEqual({ key: "c", caret: 0 });
  });

  it("refuses a line with text, or no line at all, as edge", () => {
    expect(removeEmptySentences(draft(), [1, 2], ctx())).toEqual({ kind: "refused", reason: "edge" });
    expect(removeEmptySentences(draft(), [9], ctx())).toEqual({ kind: "refused", reason: "edge" });
  });

  it("refuses a hidden line", () => {
    expect(removeEmptySentences(draft(), [1, 3], ctx({ visible: new Set([0, 1, 2]) }))).toEqual({ kind: "refused", reason: "hidden" });
  });

  it("refuses the whole batch when every sentence is empty, rather than keeping one back", () => {
    const blank = [item("a", 0, 1_000, ""), item("b", 1_000, 2_000, " ")];
    expect(removeEmptySentences(blank, [0, 1], ctx())).toEqual({ kind: "refused", reason: "last" });
    expect(removeEmptySentences(blank.slice(0, 1), [0], ctx())).toEqual({ kind: "refused", reason: "last" });
  });

  it("is a no-op with nothing to drop, and refused while locked", () => {
    expect(removeEmptySentences(draft(), [], ctx())).toEqual({ kind: "noop" });
    expect(removeEmptySentences(draft(), [1], ctx({ locked: true }))).toEqual({ kind: "refused", reason: "locked" });
  });
});
