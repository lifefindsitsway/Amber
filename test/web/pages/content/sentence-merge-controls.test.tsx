import { act, fireEvent, renderHook, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { SpeakerDto } from "../../../../src/shared/dto/speaker.ts";
import type { TranscriptSegmentDto } from "../../../../src/shared/dto/transcript.ts";
import { draftFromSegments, type DraftSegment } from "../../../../src/web/pages/content/draft-editor.tsx";
import { EmptyLinesNotice, SentenceMergeProvider, useSentenceMerge, type SentenceMergeEditing } from "../../../../src/web/pages/content/sentence-merge-controls.tsx";
import { revision, segment } from "../../../fixtures/web/content-data.ts";
import { renderApp } from "../../../fixtures/web/render.tsx";
import { editorRoutes, mockApi, puts, renderSpeakerEditor, SPEAKER_A, SPEAKER_B, talk } from "../../../fixtures/web/speaker-editor.tsx";

/** talk() — speakers A A B B B A — with the second sentence emptied. */
function withEmptyLine(at = 1): TranscriptSegmentDto[] {
  return talk().map((item, index) => (index === at ? { ...item, text: "" } : item));
}

/** Two chapters, the second starting at the fifth sentence (16 s). */
const CHAPTERS = {
  "GET /api/contents/c1/chapters": {
    body: {
      revisions: [],
      current: {
        id: "ch1",
        artifactId: "a-ch",
        origin: { kind: "platform" },
        chapters: [{ startMs: 0, endMs: 16_000, title: "一" }, { startMs: 16_000, endMs: 600_000, title: "二" }],
        quality: "normal",
        qualityReasons: [],
        stale: false,
        createdAt: 1,
      },
    },
  },
};

const row = (index: number): HTMLElement => document.querySelector<HTMLElement>(`[data-sentence-index="${index}"]`) as HTMLElement;
const input = (index: number): HTMLTextAreaElement => row(index).querySelector("textarea") as HTMLTextAreaElement;
const activate = (index: number): HTMLElement => {
  fireEvent.focus(input(index));
  return within(row(index)).getByTestId("merge-control");
};

describe("empty lines in the transcript editor", () => {
  it("shows a placeholder in an empty sentence that is not part of its text, and the actions inside its input", async () => {
    mockApi({ ...editorRoutes(withEmptyLine()), ...CHAPTERS });
    renderSpeakerEditor();
    await screen.findByDisplayValue("第1句内容。");
    expect(input(1).value).toBe("");
    expect(input(1).placeholder).toBe("此行没有文字");
    const actions = within(row(1)).getByTestId("empty-line-actions");
    expect(within(actions).getByTestId("empty-line-merge").textContent).toBe("并入上一句");
    expect(within(actions).getByTestId("empty-line-remove").textContent).toBe("删除空行");
    expect(within(actions).getByTestId("empty-line-merge").getAttribute("aria-disabled")).toBe("false");
    // Only empty lines have them.
    expect(screen.getAllByTestId("empty-line-actions")).toHaveLength(1);
  });

  it("offers the actions as soon as a sentence's text is cleared, and counts it in the notice", async () => {
    mockApi({ ...editorRoutes(withEmptyLine()), ...CHAPTERS });
    renderSpeakerEditor();
    await screen.findByDisplayValue("第1句内容。");
    expect(screen.getByTestId("empty-lines-notice").textContent).toContain("有 1 个空行");
    fireEvent.change(input(3), { target: { value: "  " } });
    expect(within(row(3)).getByTestId("empty-line-actions")).toBeTruthy();
    expect(screen.getByTestId("empty-lines-notice").textContent).toContain("有 2 个空行");
    expect((screen.getByTestId("empty-lines-remove") as HTMLButtonElement).disabled).toBe(false);
  });

  it("joins an empty first sentence into the one after", async () => {
    mockApi({ ...editorRoutes(withEmptyLine(0)), ...CHAPTERS });
    renderSpeakerEditor();
    await screen.findByDisplayValue("第2句内容。");
    expect(within(row(0)).getByTestId("empty-line-merge").textContent).toBe("并入下一句");
    const control = activate(0);
    expect(within(control).getByTestId("merge-action").getAttribute("data-direction")).toBe("down");
  });

  it("has no notice without empty lines", async () => {
    mockApi({ ...editorRoutes(), ...CHAPTERS });
    renderSpeakerEditor();
    await screen.findByDisplayValue("第1句内容。");
    expect(screen.queryByTestId("empty-lines-notice")).toBeNull();
    expect(screen.queryByTestId("empty-line-actions")).toBeNull();
  });
});

describe("「并入上一句」 under the active sentence", () => {
  it("is there with the paragraph and split actions, and says why when it is off", async () => {
    mockApi({ ...editorRoutes(), ...CHAPTERS });
    renderSpeakerEditor();
    await screen.findByDisplayValue("第1句内容。");
    const ok = activate(3);
    expect(within(row(3)).getByTestId("paragraph-control")).toBeTruthy();
    expect(within(row(3)).getByTestId("split-button")).toBeTruthy();
    expect((within(ok).getByTestId("merge-action") as HTMLButtonElement).disabled).toBe(false);
    expect(within(ok).getByTestId("merge-action").textContent).toBe("并入上一句");

    const reasons: Record<number, string> = { 0: "edge", 2: "speaker", 4: "chapter" };
    for (const [index, reason] of Object.entries(reasons)) {
      const control = activate(Number(index));
      const button = within(control).getByTestId("merge-action") as HTMLButtonElement;
      expect(button.disabled).toBe(true);
      const blocked = within(control).getByTestId("merge-blocked");
      expect(blocked.getAttribute("data-reason")).toBe(reason);
      expect(button.getAttribute("aria-describedby")).toBe(blocked.id);
    }
    expect(within(row(4)).getByTestId("merge-blocked").textContent).toBe("两句之间是章节分界，不能并句");
  });

  it("is off with a retry while the chapters could not be read", async () => {
    const { calls } = mockApi(editorRoutes());
    renderSpeakerEditor();
    await screen.findByDisplayValue("第1句内容。");
    const control = activate(3);
    expect(within(control).getByTestId("merge-blocked").getAttribute("data-reason")).toBe("chapters");
    const chapterReads = () => calls.filter((call) => call.path === "/api/contents/c1/chapters").length;
    const before = chapterReads();
    fireEvent.click(within(control).getByTestId("merge-retry-chapters"));
    await waitFor(() => expect(chapterReads()).toBe(before + 1));
  });
});

describe("useSentenceMerge", () => {
  const segments = draftFromSegments(withEmptyLine(1));
  function hookArgs(overrides: Partial<Parameters<typeof useSentenceMerge>[0]> = {}) {
    const handle = { applyBatch: vi.fn(), focusSentence: vi.fn(), focusSentenceAt: vi.fn(), hasUndo: vi.fn(), dropUndo: vi.fn() };
    const args: Parameters<typeof useSentenceMerge>[0] = {
      segments,
      resolved: segments.map((segment) => segment.speakerId ?? null),
      chapterStarts: new Set<number>(),
      visible: undefined,
      locked: false,
      joinMarked: true,
      handleRef: { current: handle },
      announce: vi.fn(),
      onMerge: vi.fn(),
      onStructureChange: vi.fn(),
      onRetryChapters: () => undefined,
      ...overrides,
    };
    return { args, handle };
  }

  it("merges the pair a sentence belongs to, telling the speakers which key is joined into which, as one named step", () => {
    const { args, handle } = hookArgs();
    const { result } = renderHook(() => useSentenceMerge(args));
    act(() => result.current.contextValue.merge(1));
    const next = handle.applyBatch.mock.lastCall?.[0] as DraftSegment[];
    expect(next.map((item) => item.id)).toEqual(["t1", "t3", "t4", "t5", "t6"]);
    expect(handle.applyBatch.mock.lastCall?.[1]).toBe("并句");
    expect(args.onMerge).toHaveBeenCalledWith(segments, "t1", "t2");
    expect(args.onStructureChange).toHaveBeenCalledTimes(1);
    expect(args.announce).toHaveBeenLastCalledWith("已并句");
  });

  it("joins an empty first sentence into the one after", () => {
    const first = draftFromSegments(withEmptyLine(0));
    const { args, handle } = hookArgs({ segments: first, resolved: first.map((segment) => segment.speakerId ?? null) });
    const { result } = renderHook(() => useSentenceMerge(args));
    act(() => result.current.contextValue.merge(0));
    expect((handle.applyBatch.mock.lastCall?.[0] as DraftSegment[])[0]).toMatchObject({ id: "t1", text: "第2句内容。", sourceSegmentIds: ["t1", "t2"] });
  });

  it("announces a refusal and changes nothing", () => {
    const { args, handle } = hookArgs({ chapterStarts: undefined });
    const { result } = renderHook(() => useSentenceMerge(args));
    act(() => result.current.contextValue.merge(1));
    expect(handle.applyBatch).not.toHaveBeenCalled();
    expect(args.onMerge).not.toHaveBeenCalled();
    expect(args.announce).toHaveBeenLastCalledWith("章节信息没有读到，暂时不能并句");
  });

  it("removes the empty lines on screen in one step", () => {
    const blank = segments.map((segment, index) => (index === 4 ? { ...segment, text: " " } : segment));
    const { args, handle } = hookArgs({ segments: blank });
    const { result } = renderHook(() => useSentenceMerge(args));
    act(() => result.current.contextValue.removeAll());
    expect((handle.applyBatch.mock.lastCall?.[0] as DraftSegment[]).map((item) => item.id)).toEqual(["t1", "t3", "t4", "t6"]);
    expect(handle.applyBatch.mock.lastCall?.[1]).toBe("删除空行");
    expect(args.announce).toHaveBeenLastCalledWith("已删除 2 个空行");
  });

  it("counts only the empty lines a filter shows", () => {
    const blank = segments.map((segment, index) => (index === 4 ? { ...segment, text: "" } : segment));
    const { args } = hookArgs({ segments: blank, visible: new Set([0, 1, 2]) });
    const { result } = renderHook(() => useSentenceMerge(args));
    expect(result.current.contextValue.emptyIndices).toEqual([1]);
    expect(result.current.contextValue.filtered).toBe(true);
    expect(result.current.contextValue.mergeBlock(3)).toBe("hidden");
  });

  it("never offers to remove the last sentence, and nothing while locked", () => {
    const allBlank = segments.map((segment) => ({ ...segment, text: "" }));
    const blank = renderHook(() => useSentenceMerge(hookArgs({ segments: allBlank }).args)).result.current.contextValue;
    expect(blank.removeAllBlock).toBe("last");
    const single = renderHook(() => useSentenceMerge(hookArgs({ segments: allBlank.slice(0, 1), resolved: [null] }).args)).result.current.contextValue;
    expect(single.removeBlock(0)).toBe("last");
    const locked = renderHook(() => useSentenceMerge(hookArgs({ locked: true }).args)).result.current.contextValue;
    expect(locked.removeAllBlock).toBe("locked");
    expect(locked.removeBlock(1)).toBe("locked");
    expect(locked.mergeBlock(1)).toBe("locked");
  });

  it("refuses merges, but not removals, while the chapters are unknown", () => {
    const { result } = renderHook(() => useSentenceMerge(hookArgs({ chapterStarts: undefined }).args));
    expect(result.current.contextValue.mergeBlock(1)).toBe("chapters");
    expect(result.current.contextValue.removeBlock(1)).toBeUndefined();
    expect(result.current.contextValue.removeAllBlock).toBeUndefined();
  });
});

describe("EmptyLinesNotice", () => {
  const editing = (overrides: Partial<SentenceMergeEditing>): SentenceMergeEditing => ({
    mergeLeftOf: (index) => index - 1,
    mergeBlock: () => undefined,
    merge: () => undefined,
    removeBlock: () => undefined,
    removeEmpty: () => undefined,
    emptyIndices: [1, 3],
    filtered: false,
    removeAllBlock: undefined,
    removeAll: () => undefined,
    retryChapters: () => undefined,
    ...overrides,
  });

  it("names the scope under a filter", () => {
    renderApp(
      <SentenceMergeProvider value={editing({ filtered: true })}>
        <EmptyLinesNotice />
      </SentenceMergeProvider>,
    );
    expect(screen.getByTestId("empty-lines-notice").textContent).toContain("当前筛选中有 2 个空行");
  });

  it("removes them all in one go", () => {
    const removeAll = vi.fn();
    renderApp(
      <SentenceMergeProvider value={editing({ removeAll })}>
        <EmptyLinesNotice />
      </SentenceMergeProvider>,
    );
    fireEvent.click(screen.getByTestId("empty-lines-remove"));
    expect(removeAll).toHaveBeenCalledTimes(1);
  });

  it("is off when only empty lines are left", () => {
    renderApp(
      <SentenceMergeProvider value={editing({ removeAllBlock: "last" })}>
        <EmptyLinesNotice />
      </SentenceMergeProvider>,
    );
    const button = screen.getByTestId("empty-lines-remove") as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(screen.getByTestId("empty-lines-blocked").textContent).toBe("全部句子都是空行，至少要保留一句");
  });
});

/** Presses Backspace in a sentence's input with the caret (or selection) given; `true` when the editor took it. */
function backspace(index: number, at: [number, number] = [0, 0], init: Partial<KeyboardEventInit & { keyCode: number }> = {}): boolean {
  const field = input(index);
  field.focus();
  field.setSelectionRange(at[0], at[1]);
  return !fireEvent.keyDown(field, { key: "Backspace", code: "Backspace", ...init });
}
const rowCount = (): number => screen.getByTestId("sentence-rows").querySelectorAll("li").length;
const status = (): string => screen.getByTestId("paragraph-status").textContent?.replace(/​/gu, "") ?? "";

describe("Backspace joins sentences", () => {
  it("in an empty line joins it into the sentence before, the caret at the end of that one; Ctrl+Z takes it back", async () => {
    const { calls } = mockApi({ ...editorRoutes(withEmptyLine()), ...CHAPTERS });
    renderSpeakerEditor();
    await screen.findByDisplayValue("第1句内容。");
    expect(backspace(1)).toBe(true);
    expect(rowCount()).toBe(5);
    expect(document.activeElement).toBe(input(0));
    expect(input(0).selectionStart).toBe("第1句内容。".length);
    expect(status()).toBe("已并句");
    await waitFor(() => expect(puts(calls)).toHaveLength(1), { timeout: 3000 });
    expect(puts(calls)[0]?.segments[0]).toMatchObject({ id: "t1", startMs: 0, endMs: 8_000, text: "第1句内容。", sourceSegmentIds: ["t1", "t2"] });
    expect(!fireEvent.keyDown(input(0), { key: "z", code: "KeyZ", ctrlKey: true })).toBe(true);
    expect(rowCount()).toBe(6);
  });

  it("at the very start of a sentence joins it into the one before, the caret at the seam", async () => {
    mockApi({ ...editorRoutes(), ...CHAPTERS });
    renderSpeakerEditor();
    await screen.findByDisplayValue("第1句内容。");
    expect(backspace(1)).toBe(true);
    expect(input(0).value).toBe("第1句内容。第2句内容。");
    expect(document.activeElement).toBe(input(0));
    expect(input(0).selectionStart).toBe("第1句内容。".length);
  });

  it("in an empty first line joins it into the next sentence", async () => {
    mockApi({ ...editorRoutes(withEmptyLine(0)), ...CHAPTERS });
    renderSpeakerEditor();
    await screen.findByDisplayValue("第2句内容。");
    expect(backspace(0)).toBe(true);
    expect(rowCount()).toBe(5);
    expect(input(0).value).toBe("第2句内容。");
    expect(input(0).selectionStart).toBe(0);
  });

  it("leaves the key to the input inside the text, with a selection, with a modifier, held down or while composing", async () => {
    mockApi({ ...editorRoutes(), ...CHAPTERS });
    renderSpeakerEditor();
    await screen.findByDisplayValue("第1句内容。");
    expect(backspace(1, [2, 2])).toBe(false);
    expect(backspace(1, [0, 2])).toBe(false);
    expect(backspace(1, [0, 0], { ctrlKey: true })).toBe(false);
    expect(backspace(1, [0, 0], { metaKey: true })).toBe(false);
    expect(backspace(1, [0, 0], { altKey: true })).toBe(false);
    expect(backspace(1, [0, 0], { shiftKey: true })).toBe(false);
    expect(backspace(1, [0, 0], { repeat: true })).toBe(false);
    expect(backspace(1, [0, 0], { isComposing: true })).toBe(false);
    expect(backspace(1, [0, 0], { keyCode: 229 })).toBe(false);
    // Nothing before the first sentence.
    expect(backspace(0)).toBe(false);
    expect(rowCount()).toBe(6);
  });

  it("when refused leaves the key to the input and says why", async () => {
    mockApi({ ...editorRoutes(), ...CHAPTERS });
    renderSpeakerEditor();
    await screen.findByDisplayValue("第1句内容。");
    // 第3句 is another speaker's.
    expect(backspace(2)).toBe(false);
    expect(rowCount()).toBe(6);
    expect(status()).toBe("两句的发言人不同，不能并句");
  });

  it("is refused while the chapters could not be read, while removing empty lines still works", async () => {
    mockApi(editorRoutes(withEmptyLine()));
    renderSpeakerEditor();
    await screen.findByDisplayValue("第1句内容。");
    expect(backspace(1)).toBe(false);
    expect(status()).toBe("章节信息没有读到，暂时不能并句");
    fireEvent.click(within(row(1)).getByTestId("empty-line-remove"));
    expect(rowCount()).toBe(5);
    expect(status()).toBe("已删除 1 个空行");
    expect(document.activeElement).toBe(input(0));
  });
});

describe("the empty-line actions", () => {
  it("join or remove the line as one undoable step; an action that is off says why", async () => {
    mockApi({ ...editorRoutes(withEmptyLine(2)), ...CHAPTERS });
    renderSpeakerEditor();
    await screen.findByDisplayValue("第1句内容。");
    // 第3句 (empty) is B's, 第2句 A's.
    const merge = within(row(2)).getByTestId("empty-line-merge");
    expect(merge.getAttribute("aria-disabled")).toBe("true");
    expect(merge.getAttribute("data-reason")).toBe("speaker");
    fireEvent.click(merge);
    expect(rowCount()).toBe(6);
    expect(status()).toBe("两句的发言人不同，不能并句");
    fireEvent.click(within(row(2)).getByTestId("empty-line-remove"));
    expect(rowCount()).toBe(5);
    expect(input(2).value).toBe("第4句内容。");
    fireEvent.click(screen.getByTestId("editor-undo"));
    expect(rowCount()).toBe(6);
  });

  it("removes every empty line from the notice, never the last sentence", async () => {
    const blank = talk().slice(0, 2).map((item) => ({ ...item, text: "" }));
    mockApi({ ...editorRoutes(blank), ...CHAPTERS });
    renderSpeakerEditor();
    await waitFor(() => expect(screen.getByTestId("empty-lines-notice").textContent).toContain("有 2 个空行"));
    expect((screen.getByTestId("empty-lines-remove") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("empty-lines-blocked").getAttribute("data-reason")).toBe("last");
    fireEvent.click(within(row(1)).getByTestId("empty-line-remove"));
    expect(rowCount()).toBe(1);
    const last = within(row(0)).getByTestId("empty-line-remove");
    expect(last.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(last);
    expect(rowCount()).toBe(1);
    expect(status()).toBe("全部句子都是空行，至少要保留一句");
  });

  it("from the notice removes them all at once", async () => {
    const two = talk().map((item, index) => (index === 1 || index === 4 ? { ...item, text: " " } : item));
    mockApi({ ...editorRoutes(two), ...CHAPTERS });
    renderSpeakerEditor();
    await screen.findByDisplayValue("第1句内容。");
    fireEvent.click(screen.getByTestId("empty-lines-remove"));
    expect(rowCount()).toBe(4);
    expect(screen.queryByTestId("empty-lines-notice")).toBeNull();
  });
});

describe("merging and the speakers the application changed", () => {
  const X1: SpeakerDto = { id: "spk-x1", ordinal: 3, colorIndex: 2, used: true, referenced: true };
  /** The current version: A A B B B. */
  const current = () => ["spk-a", "spk-a", "spk-b", "spk-b", "spk-b"].map((speakerId, index) => segment(`d${index + 1}`, index, index * 4_000, index * 4_000 + 4_000, `第${index + 1}句正文。`, { speakerId }));
  /** Another recognition: x1 over the first four sentences, B over the last. */
  const other = () => [
    segment("x-1", 0, 0, 16_000, "x1", { speakerId: "spk-x1", revisionId: "r2" }),
    segment("x-2", 1, 16_000, 20_000, "b", { speakerId: "spk-b", revisionId: "r2" }),
  ];

  it("counts the sentence kept as changed when the one joined into it was, and takes that back on undo", async () => {
    mockApi({
      ...editorRoutes(current(), [SPEAKER_A, SPEAKER_B, X1]),
      ...CHAPTERS,
      "GET /api/contents/c1/transcript/revisions": {
        body: { primaryTranscriptRevisionId: "r1", revisions: [revision("r1"), revision("r2", { kind: "asr", createdAt: 5_000 })] },
      },
      "GET /api/transcript/revisions/r2/segments": { body: { revision: revision("r2", { kind: "asr" }), items: other() } },
    });
    renderSpeakerEditor();
    await screen.findByDisplayValue("第1句正文。");
    fireEvent.click(screen.getByTestId("speaker-panel-toggle"));
    fireEvent.click(await screen.findByTestId("speaker-panel-apply"));
    const dialog = await screen.findByTestId("apply-speakers");
    await waitFor(() => expect(within(dialog).getAllByTestId("apply-map")).toHaveLength(2));
    const maps = within(dialog).getAllByTestId("apply-map") as HTMLSelectElement[];
    fireEvent.change(maps[0] as HTMLSelectElement, { target: { value: "spk-a" } });
    fireEvent.change(maps[1] as HTMLSelectElement, { target: { value: "spk-b" } });
    fireEvent.click(within(dialog).getByTestId("apply-confirm"));
    await screen.findByTestId("apply-result");
    const changed = async (): Promise<string> => {
      fireEvent.keyDown(screen.getByTestId("speaker-filter"), { key: "Enter" });
      const menu = await screen.findByTestId("speaker-filter-menu");
      const text = within(menu).getByTestId("speaker-filter-changed").textContent ?? "";
      fireEvent.keyDown(menu, { key: "Escape" });
      await waitFor(() => expect(screen.queryByTestId("speaker-filter-menu")).toBeNull());
      return text;
    };
    // d3 and d4 went from B to A.
    expect(await changed()).toContain("2");
    // d3 (changed) joins d2 (not changed): d2 now counts, d3 is gone.
    expect(backspace(2)).toBe(true);
    expect(rowCount()).toBe(4);
    expect(await changed()).toContain("2");
    expect(!fireEvent.keyDown(input(1), { key: "z", code: "KeyZ", ctrlKey: true })).toBe(true);
    expect(rowCount()).toBe(5);
    expect(await changed()).toContain("2");
  });
});
