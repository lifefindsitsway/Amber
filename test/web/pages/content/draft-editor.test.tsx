import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useEffect } from "react";
import { describe, expect, it, vi } from "vitest";
import { useContentEvents } from "../../../../src/web/api/context.tsx";
import type { ContentEvent } from "../../../../src/web/api/content-events.ts";
import { ContentPageProvider } from "../../../../src/web/pages/content/content-context.tsx";
import { ApiClient } from "../../../../src/web/api/client.ts";
import { createQueryClient } from "../../../../src/web/api/context.tsx";
import { contentKeys } from "../../../../src/web/pages/content/content-data.ts";
import { DraftEditor, draftFromSegments, loadDraft, withInheritedParagraphs } from "../../../../src/web/pages/content/draft-editor.tsx";
import { contentDetail, revision, segment, SEGMENTS } from "../../../fixtures/web/content-data.ts";
import { mockApi, renderApp, type RecordedCall } from "../../../fixtures/web/render.tsx";
import { recognition, segmentRoute, type Row } from "../../../fixtures/web/speaker-compare.ts";
import { commitBodies, editorRoutes, puts as speakerPuts, renderSpeakerEditor, talk } from "../../../fixtures/web/speaker-editor.tsx";
import { confirmTwoStep, passTwoStepGuard } from "../../../fixtures/web/two-step.ts";

const NOT_FOUND = { status: 404, body: { error: { class: "not_found", code: "not_found", retryDisposition: "never", userMessage: "" } } };

function draftChanged(currentVersion?: number) {
  return {
    status: 409,
    body: { error: { class: "conflict", code: "conflict.draft_changed", retryDisposition: "never", userMessage: "", details: currentVersion === undefined ? {} : { currentVersion } } },
  };
}

/** A saved draft as the server returns it. */
function savedDraft(version: number, segments = draftFromSegments(SEGMENTS)) {
  return { id: "d1", contentId: "c1", baseRevisionId: "r1", version, segments, updatedAt: 1 };
}

/** The base revision `r1`: a saved draft without paragraph marks reads it for the marks it inherits. */
const BASE = { "GET /api/transcript/revisions/r1/segments": { body: { revision: revision("r1"), items: SEGMENTS } } };

/** Answers a PUT with the body it was sent, at `version`. */
const echo = (version: number) => (call: RecordedCall) => ({ body: { id: "d1", contentId: "c1", ...(call.body as object), version, updatedAt: 1 } });

function renderEditor(onClose = vi.fn()) {
  const state = { content: contentDetail(), primaryRevisionId: "r1", selection: undefined, select: vi.fn(), openTab: vi.fn(), highlightThreshold: 80, setHighlightThreshold: vi.fn(), openSubtitleEditor: vi.fn(), navigation: 0, switchRevision: vi.fn() };
  renderApp(
    <ContentPageProvider value={state}>
      <DraftEditor base={revision("r1")} primaryRevisionId="r1" onClose={onClose} />
    </ContentPageProvider>,
  );
  return onClose;
}

const puts = (calls: RecordedCall[]) => calls.filter((call) => call.method === "PUT").map((call) => call.body as { expectedVersion: number | null; segments: Array<{ text: string }> });

describe("DraftEditor", () => {
  it("starts from the base sentences, each pointing at its source", () => {
    expect(draftFromSegments(SEGMENTS)[1]).toEqual({ id: "s2", startMs: 4_000, endMs: 8_000, text: "先看向量库。", sourceSegmentIds: ["s2"], speakerId: null });
  });

  it("takes a marked revision's paragraphs into a new draft, and none from a revision without", () => {
    const marked = [segment("a", 0, 0, 1_000, "甲", { paragraphStart: true }), segment("b", 1, 1_000, 2_000, "乙", { paragraphStart: false })];
    expect(draftFromSegments(marked).map((item) => item.paragraphStart)).toEqual([true, false]);
    expect(draftFromSegments(SEGMENTS).some((item) => "paragraphStart" in item)).toBe(false);
  });

  it("fills a saved draft without marks with what it inherits from a marked base, and leaves other drafts alone", () => {
    const base = [
      segment("a", 0, 0, 1_000, "甲", { paragraphStart: true }),
      segment("b", 1, 1_000, 2_000, "乙", { paragraphStart: true }),
      segment("c", 2, 2_000, 3_000, "丙", { paragraphStart: false }),
    ];
    // The draft dropped 乙, a paragraph start: 丙 opens that paragraph instead.
    const draft = base.filter((item) => item.id !== "b").map((item) => ({ id: item.id, startMs: item.startMs, endMs: item.endMs, text: item.text, sourceSegmentIds: [item.id], speakerId: null }));
    expect(withInheritedParagraphs(draft, base).map((item) => item.paragraphStart)).toEqual([true, true]);
    const unmarked = SEGMENTS;
    const plain = draftFromSegments(SEGMENTS);
    expect(withInheritedParagraphs(plain, unmarked)).toBe(plain);
    const explicit = draftFromSegments(base);
    expect(withInheritedParagraphs(explicit, unmarked)).toBe(explicit);
  });

  it("states each sentence's speaker in a new draft: the source's, or null for none", () => {
    const draft = draftFromSegments([segment("a", 0, 0, 1_000, "甲", { speakerId: "spk-a" }), segment("b", 1, 1_000, 2_000, "乙")]);
    expect(draft.map((item) => item.speakerId)).toEqual(["spk-a", null]);
  });

  it("saves before committing, names the draft version, and shows a changed primary instead of overwriting", async () => {
    let commits = 0;
    const { calls } = mockApi({
      "GET /api/contents/c1/transcript/draft": NOT_FOUND,
      "GET /api/transcript/revisions/r1/segments": { body: { revision: revision("r1"), items: SEGMENTS } },
      "PUT /api/contents/c1/transcript/draft": echo(1),
      "POST /api/contents/c1/transcript/draft/commit": () => {
        commits += 1;
        return commits === 1
          ? { status: 409, body: { error: { class: "conflict", code: "conflict.primary_changed", retryDisposition: "never", userMessage: "", details: { currentPrimaryRevisionId: "r2" } } } }
          : { status: 201, body: revision("m1", { kind: "manual", parentRevisionId: "r1" }) };
      },
    });
    const onClose = renderEditor();
    const first = await screen.findByDisplayValue("今天讲检索。");
    fireEvent.change(first, { target: { value: "今天讲检索增强。" } });
    fireEvent.click(screen.getByTestId("draft-commit"));
    expect(await screen.findByTestId("draft-conflict")).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    const commitBodies = () => calls.filter((call) => call.path.endsWith("/commit")).map((call) => call.body);
    expect(commitBodies()).toEqual([{ expectedPrimaryRevisionId: "r1", draftVersion: 1 }]);
    expect(puts(calls)).toHaveLength(1);
    expect(puts(calls)[0]?.expectedVersion).toBeNull();
    expect(puts(calls)[0]?.segments[0]?.text).toBe("今天讲检索增强。");

    fireEvent.click(screen.getByText("仍然提交"));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(commitBodies()).toEqual([
      { expectedPrimaryRevisionId: "r1", draftVersion: 1 },
      { expectedPrimaryRevisionId: "r2", draftVersion: 1 },
    ]);
    // Already saved: the retry does not save again.
    expect(puts(calls)).toHaveLength(1);
  });

  it("discards a saved draft at its version, only after a second confirmation", async () => {
    const { calls } = mockApi({
      ...BASE, "GET /api/contents/c1/transcript/draft": { body: savedDraft(3) },
      "DELETE /api/contents/c1/transcript/draft": { status: 204 },
    });
    const onClose = renderEditor();
    await screen.findByDisplayValue("今天讲检索。");
    const discard = screen.getByTestId("draft-discard");
    expect(screen.getByRole("button", { name: "放弃草稿" })).toBe(discard);
    fireEvent.click(discard);
    expect(screen.getByRole("button", { name: "确认放弃草稿" })).toBe(discard);
    // A second press right away is a double click, not the confirmation.
    fireEvent.click(discard);
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);
    passTwoStepGuard();
    fireEvent.click(discard);
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(calls.filter((call) => call.method === "DELETE").map((call) => call.path)).toEqual(["/api/contents/c1/transcript/draft?version=3"]);
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
  });

  it("leaves a draft that never reached the server without any request", async () => {
    const { calls } = mockApi({
      "GET /api/contents/c1/transcript/draft": NOT_FOUND,
      "GET /api/transcript/revisions/r1/segments": { body: { revision: revision("r1"), items: SEGMENTS } },
    });
    const onClose = renderEditor();
    await screen.findByDisplayValue("今天讲检索。");
    confirmTwoStep(() => screen.getByTestId("draft-discard"));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(calls.some((call) => call.method === "DELETE" || call.method === "PUT")).toBe(false);
  });

  it("on a draft changed elsewhere, 「以本窗口为准」 overwrites at the server's version", async () => {
    let saves = 0;
    const { calls } = mockApi({
      ...BASE, "GET /api/contents/c1/transcript/draft": { body: savedDraft(3) },
      "PUT /api/contents/c1/transcript/draft": (call) => {
        saves += 1;
        return saves === 1 ? draftChanged(5) : echo(6)(call);
      },
    });
    renderEditor();
    fireEvent.change(await screen.findByDisplayValue("今天讲检索。"), { target: { value: "本窗口" } });
    expect(await screen.findByTestId("draft-changed", {}, { timeout: 3000 })).toBeTruthy();
    expect((screen.getByTestId("draft-commit") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId("draft-keep-mine"));
    await waitFor(() => expect(puts(calls)).toHaveLength(2));
    expect(puts(calls).map((body) => body.expectedVersion)).toEqual([3, 5]);
    expect(puts(calls)[1]?.segments[0]?.text).toBe("本窗口");
    await waitFor(() => expect(screen.queryByTestId("draft-changed")).toBeNull());
  });

  it("「以本窗口为准」 re-creates a draft that is gone; 「载入最新」 takes the other window's text", async () => {
    let gets = 0;
    let saves = 0;
    const { calls } = mockApi({
      ...BASE,
      "GET /api/contents/c1/transcript/draft": () => {
        gets += 1;
        return { body: gets === 1 ? savedDraft(3) : savedDraft(7, draftFromSegments([segment("s1", 0, 0, 4_000, "另一个窗口")])) };
      },
      "PUT /api/contents/c1/transcript/draft": (call) => {
        saves += 1;
        return saves === 1 ? draftChanged() : echo(1)(call);
      },
    });
    renderEditor();
    fireEvent.change(await screen.findByDisplayValue("今天讲检索。"), { target: { value: "本窗口" } });
    await screen.findByTestId("draft-changed", {}, { timeout: 3000 });
    // The banner names the conflict; the status line does not repeat it.
    expect(screen.getByTestId("draft-save-status").textContent).toBe("未保存");
    fireEvent.click(screen.getByTestId("draft-load-latest"));
    expect(await screen.findByDisplayValue("另一个窗口")).toBeTruthy();
    expect(screen.queryByTestId("draft-changed")).toBeNull();
    fireEvent.change(screen.getByDisplayValue("另一个窗口"), { target: { value: "再改" } });
    await waitFor(() => expect(puts(calls)).toHaveLength(2), { timeout: 3000 });
    expect(puts(calls)[1]?.expectedVersion).toBe(7);
  });

  it("shows a failed save with a retry, and asks before leaving unsaved edits", async () => {
    let saves = 0;
    mockApi({
      ...BASE, "GET /api/contents/c1/transcript/draft": { body: savedDraft(3) },
      "PUT /api/contents/c1/transcript/draft": (call) => {
        saves += 1;
        return saves === 1 ? { status: 500, body: { error: { class: "internal", code: "internal", retryDisposition: "never", userMessage: "" } } } : echo(4)(call);
      },
    });
    const onClose = renderEditor();
    fireEvent.change(await screen.findByDisplayValue("今天讲检索。"), { target: { value: "改了" } });
    expect(await screen.findByTestId("draft-retry", {}, { timeout: 3000 })).toBeTruthy();
    expect(screen.getByTestId("draft-save-status").textContent).toContain("保存失败");
    fireEvent.click(screen.getByTestId("draft-exit"));
    expect(await screen.findByText("还有修改没有保存到草稿，退出后这些修改会丢失。")).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("取消"));
    fireEvent.click(screen.getByTestId("draft-retry"));
    await waitFor(() => expect(screen.getByTestId("draft-save-status").textContent).toBe("自动保存"));
    fireEvent.click(screen.getByTestId("draft-exit"));
    expect(onClose).toHaveBeenCalled();
  });
});

const PRIMARY_CHANGED = { status: 409, body: { error: { class: "conflict", code: "conflict.primary_changed", retryDisposition: "never", userMessage: "", details: { currentPrimaryRevisionId: "r2" } } } };
const COMMITTED = { status: 201, body: revision("m1", { kind: "manual", parentRevisionId: "r1", segmentCount: 3 }) };

/** Holds every commit request until the returned function is called; other requests pass. */
function holdCommits(): () => void {
  const inner = globalThis.fetch;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    if (String(input).endsWith("/commit")) await gate;
    return inner(input, init);
  });
  return release;
}

describe("DraftEditor close result", () => {
  it("reports 放弃草稿 as discarded, once", async () => {
    mockApi({ ...BASE, "GET /api/contents/c1/transcript/draft": { body: savedDraft(3) }, "DELETE /api/contents/c1/transcript/draft": { status: 204 } });
    const onClose = renderEditor();
    await screen.findByDisplayValue("今天讲检索。");
    confirmTwoStep(() => screen.getByTestId("draft-discard"));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(onClose.mock.calls).toEqual([[{ kind: "discarded" }]]);
    // The editor is still on screen here (its parent did not unmount it): a later 退出 reports nothing more.
    fireEvent.click(screen.getByTestId("draft-exit"));
    await act(async () => undefined);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("reports 退出 as exited", async () => {
    mockApi({ ...BASE, "GET /api/contents/c1/transcript/draft": { body: savedDraft(3) } });
    const onClose = renderEditor();
    await screen.findByDisplayValue("今天讲检索。");
    fireEvent.click(screen.getByTestId("draft-exit"));
    expect(onClose.mock.calls).toEqual([[{ kind: "exited" }]]);
  });

  it("reports a commit with the new revision and the draft exactly as saved, though typing went on during the commit", async () => {
    mockApi({
      "GET /api/contents/c1/transcript/draft": NOT_FOUND,
      "GET /api/transcript/revisions/r1/segments": { body: { revision: revision("r1"), items: SEGMENTS } },
      "PUT /api/contents/c1/transcript/draft": echo(1),
      "POST /api/contents/c1/transcript/draft/commit": COMMITTED,
    });
    const release = holdCommits();
    const onClose = renderEditor();
    fireEvent.change(await screen.findByDisplayValue("今天讲检索。"), { target: { value: "今天讲检索增强。" } });
    fireEvent.click(screen.getByTestId("draft-commit"));
    await waitFor(() => expect((screen.getByTestId("draft-commit") as HTMLButtonElement).disabled).toBe(true));
    // Saved, and the commit is on its way: what is typed now is not part of it.
    await waitFor(() => expect(screen.getByTestId("draft-save-status").textContent).toBe("自动保存"));
    fireEvent.change(screen.getByDisplayValue("先看向量库。"), { target: { value: "提交途中又改了。" } });
    expect(screen.getByDisplayValue("提交途中又改了。")).toBeTruthy();
    release();
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    const saved = draftFromSegments(SEGMENTS).map((item, index) => (index === 0 ? { ...item, text: "今天讲检索增强。" } : item));
    expect(onClose.mock.calls).toEqual([[{ kind: "committed", revisionId: "m1", segmentCount: 3, baseRevisionId: "r1", committed: saved }]]);
  });

  it("reports 重新加载 after a changed primary as reload, and nothing for the conflict itself", async () => {
    mockApi({
      ...BASE, "GET /api/contents/c1/transcript/draft": { body: savedDraft(3) },
      "POST /api/contents/c1/transcript/draft/commit": PRIMARY_CHANGED,
    });
    const onClose = renderEditor();
    await screen.findByDisplayValue("今天讲检索。");
    fireEvent.click(screen.getByTestId("draft-commit"));
    expect(await screen.findByTestId("draft-conflict")).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("重新加载"));
    expect(onClose.mock.calls).toEqual([[{ kind: "reload" }]]);
  });

  it("stays open when the commit fails, and shows why", async () => {
    mockApi({
      ...BASE, "GET /api/contents/c1/transcript/draft": { body: savedDraft(3) },
      "POST /api/contents/c1/transcript/draft/commit": { status: 500, body: { error: { class: "internal", code: "internal", retryDisposition: "never", userMessage: "" } } },
    });
    const onClose = renderEditor();
    await screen.findByDisplayValue("今天讲检索。");
    fireEvent.click(screen.getByTestId("draft-commit"));
    expect(await screen.findByText("服务内部错误")).toBeTruthy();
    await waitFor(() => expect((screen.getByTestId("draft-commit") as HTMLButtonElement).disabled).toBe(false));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue("今天讲检索。")).toBeTruthy();
  });

  it("closes once with the commit when 仍然提交 succeeds", async () => {
    let commits = 0;
    mockApi({
      ...BASE, "GET /api/contents/c1/transcript/draft": { body: savedDraft(3) },
      "POST /api/contents/c1/transcript/draft/commit": () => {
        commits += 1;
        return commits === 1 ? PRIMARY_CHANGED : COMMITTED;
      },
    });
    const onClose = renderEditor();
    await screen.findByDisplayValue("今天讲检索。");
    fireEvent.click(screen.getByTestId("draft-commit"));
    fireEvent.click(await screen.findByText("仍然提交"));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(onClose.mock.calls).toEqual([[{ kind: "committed", revisionId: "m1", segmentCount: 3, baseRevisionId: "r1", committed: draftFromSegments(SEGMENTS) }]]);
    fireEvent.click(screen.getByTestId("draft-exit"));
    await act(async () => undefined);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("DraftEditor and speakers", () => {
  it("saves a new draft with every sentence stating its speaker", async () => {
    const { calls } = mockApi(editorRoutes());
    renderSpeakerEditor();
    fireEvent.change(await screen.findByDisplayValue("第1句内容。"), { target: { value: "改过。" } });
    await waitFor(() => expect(speakerPuts(calls)).toHaveLength(1), { timeout: 3000 });
    expect(speakerPuts(calls)[0]?.segments.map((item) => item["speakerId"])).toEqual(["spk-a", "spk-a", "spk-b", "spk-b", "spk-b", "spk-a"]);
  });

  it("keeps an older draft's sentences as they are, speakers absent, while showing the source's speakers", async () => {
    const old = talk().map((item) => ({ id: item.id, startMs: item.startMs, endMs: item.endMs, text: item.text, sourceSegmentIds: [item.id] }));
    const { calls } = mockApi({
      ...editorRoutes(),
      "GET /api/contents/c1/transcript/draft": { body: { id: "d1", contentId: "c1", baseRevisionId: "r1", version: 2, segments: old, updatedAt: 1 } },
    });
    renderSpeakerEditor();
    fireEvent.change(await screen.findByDisplayValue("第1句内容。"), { target: { value: "改过。" } });
    await waitFor(() => expect(screen.getAllByTestId("speaker-lead")[2]?.getAttribute("aria-label")).toBe("发言人：林雪"));
    await waitFor(() => expect(speakerPuts(calls)).toHaveLength(1), { timeout: 3000 });
    for (const sent of speakerPuts(calls)[0]?.segments ?? []) expect(sent).not.toHaveProperty("speakerId");
  });

  it("keeps speakerReview through a save and a reload of the draft", async () => {
    const reviewed = talk().map((item, index) => ({ id: item.id, startMs: item.startMs, endMs: item.endMs, text: item.text, sourceSegmentIds: [item.id], speakerId: item.speakerId ?? null, speakerReview: index === 2 ? ("needs_review" as const) : ("auto" as const) }));
    let stored: unknown = reviewed;
    let version = 3;
    const { calls } = mockApi({
      ...editorRoutes(),
      "GET /api/contents/c1/transcript/draft": () => ({ body: { id: "d1", contentId: "c1", baseRevisionId: "r1", version, segments: stored, updatedAt: 1 } }),
      "PUT /api/contents/c1/transcript/draft": (call) => {
        stored = (call.body as { segments: unknown }).segments;
        version += 1;
        return { body: { id: "d1", contentId: "c1", ...(call.body as object), version, updatedAt: 1 } };
      },
    });
    renderSpeakerEditor();
    fireEvent.change(await screen.findByDisplayValue("第1句内容。"), { target: { value: "改过。" } });
    await waitFor(() => expect(speakerPuts(calls)).toHaveLength(1), { timeout: 3000 });
    expect(speakerPuts(calls)[0]?.segments.map((item) => item["speakerReview"])).toEqual(["auto", "auto", "needs_review", "auto", "auto", "auto"]);
    cleanup();
    renderSpeakerEditor();
    await screen.findByDisplayValue("改过。");
    await waitFor(() => expect(screen.getAllByTestId("speaker-lead-review")).toHaveLength(1));
    expect(screen.getByTestId("draft-review-count").textContent).toBe("需确认 1");
  });

  it("filters a 2,888-sentence draft to the sentences to confirm, edits and reassigns some, and commits all 2,888 as they were otherwise", async () => {
    const total = 2_888;
    const toConfirm = new Set(Array.from({ length: 50 }, (_, index) => index * 57 + 3));
    const draft = Array.from({ length: total }, (_, index) => ({
      id: `n${index}`,
      startMs: index * 1_000,
      endMs: index * 1_000 + 900,
      text: `第${index}句。`,
      sourceSegmentIds: [`n${index}`],
      speakerId: index % 7 < 3 ? "spk-a" : "spk-b",
      speakerReview: toConfirm.has(index) ? ("needs_review" as const) : ("auto" as const),
    }));
    const { calls } = mockApi({
      ...editorRoutes(),
      "GET /api/contents/c1/transcript/draft": { body: { id: "d1", contentId: "c1", baseRevisionId: "r1", version: 5, segments: draft, updatedAt: 1 } },
    });
    renderSpeakerEditor();
    await screen.findByDisplayValue("第0句。");
    fireEvent.click(screen.getByTestId("draft-review-count"));
    await waitFor(() => expect(screen.getAllByTestId("speaker-lead")).toHaveLength(50));
    expect(screen.getByTestId("speaker-filter-bar").textContent).toContain(`50 / ${total.toLocaleString()}`);
    const confirmed = [...toConfirm].sort((a, b) => a - b);
    // Three texts edited, and three speakers changed with the digit keys, all inside the filtered view.
    const edited = new Set([confirmed[0] as number, confirmed[1] as number, confirmed[49] as number]);
    for (const index of edited) fireEvent.change(screen.getByDisplayValue(`第${index}句。`), { target: { value: `改${index}。` } });
    const reassigned = new Map<number, string>();
    const targets = [10, 25, 40].map((position) => ({ index: confirmed[position] as number, lead: screen.getAllByTestId("speaker-lead")[position] as HTMLElement }));
    for (const { index, lead } of targets) {
      const was = draft[index]?.speakerId;
      reassigned.set(index, was === "spk-a" ? "spk-b" : "spk-a");
      fireEvent.keyDown(lead, { key: was === "spk-a" ? "2" : "1" });
    }
    await waitFor(() => expect(screen.getAllByTestId("speaker-lead")).toHaveLength(47));
    expect(screen.getByTestId("draft-review-count").textContent).toBe("需确认 47");

    fireEvent.click(screen.getByTestId("draft-commit"));
    fireEvent.click(await screen.findByTestId("commit-review-accept"));
    await waitFor(() => expect(commitBodies(calls)).toHaveLength(1));
    expect(commitBodies(calls)[0]).toEqual({ expectedPrimaryRevisionId: "r1", draftVersion: 1, speakerReview: "accept_suggestions" });

    // Every sentence, hidden or not, is what it was except the six that were touched.
    const last = speakerPuts(calls).at(-1)?.segments ?? [];
    expect(last).toHaveLength(total);
    const expected = draft.map((original, index) => ({
      ...original,
      ...(edited.has(index) ? { text: `改${index}。` } : {}),
      ...(reassigned.has(index) ? { speakerId: reassigned.get(index) } : {}),
    }));
    for (const index of reassigned.keys()) delete (expected[index] as { speakerReview?: string }).speakerReview;
    expect(last).toEqual(expected);
  }, 60_000);

  it("tells the user's other tabs about the speakers when it commits", async () => {
    const seen: ContentEvent[] = [];
    function Listen() {
      const events = useContentEvents();
      useEffect(() => events.subscribe((event) => seen.push(event)), [events]);
      return null;
    }
    const { calls } = mockApi(editorRoutes());
    renderSpeakerEditor({
      wrap: (children) => (
        <>
          <Listen />
          {children}
        </>
      ),
    });
    fireEvent.change(await screen.findByDisplayValue("第1句内容。"), { target: { value: "改过。" } });
    fireEvent.click(screen.getByTestId("draft-commit"));
    await waitFor(() => expect(commitBodies(calls)).toHaveLength(1));
    await waitFor(() => expect(seen).toContainEqual({ type: "speakersChanged", contentId: "c1" }));
  });
});

/** The revision list with `r1` (the editor's base) reviewed or not, and any other revisions. */
function revisionsRoute(confirmed: boolean, others: ReturnType<typeof revision>[] = []) {
  return { "GET /api/contents/c1/transcript/revisions": { body: { primaryTranscriptRevisionId: "r1", revisions: [revision("r1", confirmed ? { speakersConfirmedAt: 5 } : {}), ...others] } } };
}

/** Gives the first sentence (陈明's) to 林雪 with the digit key on its speaker lead. */
async function reassignFirst() {
  const lead = (await screen.findAllByTestId("speaker-lead"))[0] as HTMLElement;
  fireEvent.keyDown(lead, { key: "2" });
  await waitFor(() => expect(screen.getAllByTestId("speaker-lead")[0]?.getAttribute("aria-label")).toBe("发言人：林雪"));
}

describe("DraftEditor 保持发言人已核对", () => {
  it("is offered only when the base is reviewed and the draft changes who says something", async () => {
    mockApi({ ...editorRoutes(), ...revisionsRoute(true) });
    renderSpeakerEditor();
    fireEvent.change(await screen.findByDisplayValue("第1句内容。"), { target: { value: "只改了字。" } });
    await act(async () => undefined);
    expect(screen.queryByTestId("keep-speakers-confirmed")).toBeNull();
    await reassignFirst();
    const keep = await screen.findByTestId("keep-speakers-confirmed");
    expect(keep.textContent).toContain("保持发言人已核对");
    expect((within(keep).getByTestId("keep-speakers-confirmed-input") as HTMLInputElement).checked).toBe(false);
  });

  it("is not offered over a base whose speakers are not reviewed", async () => {
    mockApi({ ...editorRoutes(), ...revisionsRoute(false) });
    renderSpeakerEditor();
    await screen.findByDisplayValue("第1句内容。");
    await reassignFirst();
    await act(async () => undefined);
    expect(screen.queryByTestId("keep-speakers-confirmed")).toBeNull();
  });

  it("sends nothing about the review while unticked", async () => {
    const { calls } = mockApi({ ...editorRoutes(), ...revisionsRoute(true) });
    const onClose = renderSpeakerEditor();
    await screen.findByDisplayValue("第1句内容。");
    await reassignFirst();
    await screen.findByTestId("keep-speakers-confirmed");
    fireEvent.click(screen.getByTestId("draft-commit"));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(commitBodies(calls)).toEqual([{ expectedPrimaryRevisionId: "r1", draftVersion: 1 }]);
  });

  it("keeps the review when ticked, on the commit and on its retry after the primary changed", async () => {
    let commits = 0;
    const { calls } = mockApi({
      ...editorRoutes(),
      ...revisionsRoute(true),
      "POST /api/contents/c1/transcript/draft/commit": () => {
        commits += 1;
        return commits === 1
          ? { status: 409, body: { error: { class: "conflict", code: "conflict.primary_changed", retryDisposition: "never", userMessage: "", details: { currentPrimaryRevisionId: "r2" } } } }
          : { status: 201, body: revision("m1", { kind: "manual", parentRevisionId: "r1" }) };
      },
    });
    const onClose = renderSpeakerEditor();
    await screen.findByDisplayValue("第1句内容。");
    await reassignFirst();
    fireEvent.click(await screen.findByTestId("keep-speakers-confirmed-input"));
    expect((screen.getByTestId("keep-speakers-confirmed-input") as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByTestId("draft-commit"));
    expect(await screen.findByTestId("draft-conflict")).toBeTruthy();
    fireEvent.click(screen.getByText("仍然提交"));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(commitBodies(calls)).toEqual([
      { expectedPrimaryRevisionId: "r1", draftVersion: 1, speakersConfirmed: true },
      { expectedPrimaryRevisionId: "r2", draftVersion: 1, speakersConfirmed: true },
    ]);
  });
});

describe("DraftEditor cross-recognition comparison", () => {
  // Another vendor's recognition: the same two voices, except that it gives the fifth sentence to 陈明's voice.
  const OTHER = recognition("r2", "scribe_v2", { comparison: true });
  const THEIRS: Row[] = [
    [0, 4_000, 3],
    [4_000, 8_000, 3],
    [8_000, 12_000, 4],
    [12_000, 16_000, 4],
    [16_000, 20_000, 3],
    [20_000, 24_000, 3],
  ];
  const routes = () => ({ ...editorRoutes(), ...revisionsRoute(false, [OTHER]), ...segmentRoute("r2", THEIRS, OTHER) });
  const rowCount = (): number => screen.getAllByTestId("speaker-lead").length;

  async function openComparison() {
    fireEvent.click(screen.getByTestId("comparison-toggle"));
    const panel = await screen.findByTestId("comparison-panel");
    await within(panel).findByTestId("comparison-header");
    return panel;
  }

  it("opens and closes the panel from its toggle, which says whether it is open", async () => {
    mockApi(routes());
    renderSpeakerEditor();
    await screen.findByDisplayValue("第1句内容。");
    const toggle = screen.getByTestId("comparison-toggle");
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    const panel = await openComparison();
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(within(panel).getByTestId("comparison-header").textContent).toContain("归属不同 1");
    fireEvent.click(toggle);
    expect(screen.queryByTestId("comparison-panel")).toBeNull();
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
  });

  it("filters the rows by a picked category, names it in the bar, and lifts it from 「全部」", async () => {
    mockApi(routes());
    renderSpeakerEditor();
    await screen.findByDisplayValue("第1句内容。");
    expect(rowCount()).toBe(6);
    const panel = await openComparison();
    fireEvent.click(within(panel).getByTestId("comparison-filter-different"));
    await waitFor(() => expect(rowCount()).toBe(1));
    expect(screen.getByDisplayValue("第5句内容。")).toBeTruthy();
    expect(screen.getByTestId("speaker-filter-bar").textContent).toContain("只显示「归属不同」：1 / 6 句");
    expect(screen.getByTestId("speaker-filter").textContent).toContain("归属不同");
    fireEvent.click(within(panel).getByTestId("comparison-filter-all"));
    await waitFor(() => expect(rowCount()).toBe(6));
    expect(screen.queryByTestId("speaker-filter-bar")).toBeNull();
  });

  it("lifts a category filter when the panel is closed", async () => {
    mockApi(routes());
    renderSpeakerEditor();
    await screen.findByDisplayValue("第1句内容。");
    const panel = await openComparison();
    fireEvent.click(within(panel).getByTestId("comparison-filter-different"));
    await waitFor(() => expect(rowCount()).toBe(1));
    fireEvent.click(screen.getByTestId("comparison-toggle"));
    await waitFor(() => expect(rowCount()).toBe(6));
    expect(screen.queryByTestId("speaker-filter-bar")).toBeNull();
  });

  it("leaves a speaker filter picked in the editor's menu alone, whatever the comparison does", async () => {
    mockApi(routes());
    renderSpeakerEditor();
    await screen.findByDisplayValue("第1句内容。");
    const panel = await openComparison();
    fireEvent.keyDown(screen.getByTestId("speaker-filter"), { key: "Enter" });
    fireEvent.click(await screen.findByTestId("speaker-filter-speaker-spk-b"));
    await waitFor(() => expect(rowCount()).toBe(3));
    expect(screen.getByTestId("speaker-filter-bar").textContent).toContain("只显示「林雪」：3 / 6 句");
    // 「全部」 in the comparison is already on; pressing it again lifts nothing of the editor's.
    fireEvent.click(within(panel).getByTestId("comparison-filter-all"));
    await act(async () => undefined);
    expect(rowCount()).toBe(3);
    // A change of the sentences makes the comparison report again; the speaker filter stays.
    fireEvent.change(screen.getByDisplayValue("第3句内容。"), { target: { value: "改过的第3句。" } });
    await act(async () => undefined);
    expect(rowCount()).toBe(3);
    expect(screen.getByTestId("speaker-filter-bar").textContent).toContain("林雪");
    // Closing the panel does not lift it either.
    fireEvent.click(screen.getByTestId("comparison-toggle"));
    await act(async () => undefined);
    expect(rowCount()).toBe(3);
  });

  it("keeps a speaker filter picked after a category when the sentences change", async () => {
    mockApi(routes());
    renderSpeakerEditor();
    await screen.findByDisplayValue("第1句内容。");
    const panel = await openComparison();
    fireEvent.click(within(panel).getByTestId("comparison-filter-different"));
    await waitFor(() => expect(rowCount()).toBe(1));
    fireEvent.keyDown(screen.getByTestId("speaker-filter"), { key: "Enter" });
    fireEvent.click(await screen.findByTestId("speaker-filter-speaker-spk-b"));
    await waitFor(() => expect(rowCount()).toBe(3));
    fireEvent.change(screen.getByDisplayValue("第3句内容。"), { target: { value: "改过的第3句。" } });
    await act(async () => undefined);
    expect(screen.getByTestId("speaker-filter-bar").textContent).toContain("林雪");
    expect(rowCount()).toBe(3);
    // The menu's filter replaced the category, so the comparison shows 「全部」; one press picks the category again.
    expect(within(panel).getByTestId("comparison-filter-all").getAttribute("aria-pressed")).toBe("true");
    expect(within(panel).getByTestId("comparison-filter-different").getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(within(panel).getByTestId("comparison-filter-different"));
    await waitFor(() => expect(rowCount()).toBe(1));
    expect(screen.getByTestId("speaker-filter-bar").textContent).toContain("归属不同");
  });

  it("shows 「全部」 in the comparison once a filter is picked in the editor's menu, so one press re-applies the category", async () => {
    mockApi(routes());
    renderSpeakerEditor();
    await screen.findByDisplayValue("第1句内容。");
    const panel = await openComparison();
    const chip = within(panel).getByTestId("comparison-filter-different");
    fireEvent.click(chip);
    await waitFor(() => expect(rowCount()).toBe(1));
    expect(chip.getAttribute("aria-pressed")).toBe("true");
    fireEvent.keyDown(screen.getByTestId("speaker-filter"), { key: "Enter" });
    fireEvent.click(await screen.findByTestId("speaker-filter-speaker-spk-b"));
    await waitFor(() => expect(rowCount()).toBe(3));
    await waitFor(() => expect(chip.getAttribute("aria-pressed")).toBe("false"));
    expect(within(panel).getByTestId("comparison-filter-all").getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(chip);
    await waitFor(() => expect(rowCount()).toBe(1));
    expect(chip.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("speaker-filter-bar").textContent).toContain("归属不同");
  });

  it("follows the comparison while its category filter is shown", async () => {
    mockApi(routes());
    renderSpeakerEditor();
    await screen.findByDisplayValue("第1句内容。");
    const panel = await openComparison();
    fireEvent.click(within(panel).getByTestId("comparison-filter-different"));
    await waitFor(() => expect(rowCount()).toBe(1));
    // Giving the listed sentence to the speaker the other recognition heard leaves nothing to list.
    fireEvent.keyDown(screen.getAllByTestId("speaker-lead")[0] as HTMLElement, { key: "1" });
    await waitFor(() => expect(screen.getByTestId("speaker-filter-bar").textContent).toBe("没有「归属不同」的句子显示全部"));
  });
});

describe("loadDraft: how joined text reads, and sentence ids", () => {
  const marked = [segment("a", 0, 0, 1_000, "甲", { paragraphStart: true }), segment("b", 1, 1_000, 2_000, "乙", { paragraphStart: false })];
  const loose = marked.map((item) => ({ ...item, looseJoin: true as const }));
  const segmentsRoute = (id: string, items: readonly object[]) => ({ [`GET /api/transcript/revisions/${id}/segments`]: { body: { revision: revision(id), items } } });
  /** A saved draft over `baseRevisionId`, with explicit paragraphs: its own marks never decide how it joins. */
  const explicitDraft = (baseRevisionId: string) => ({
    id: "d1",
    contentId: "c1",
    baseRevisionId,
    version: 2,
    segments: draftFromSegments(SEGMENTS).map((item, index) => ({ ...item, paragraphStart: index !== 1 })),
    updatedAt: 1,
  });
  const load = (routes: Parameters<typeof mockApi>[0], queryClient = createQueryClient()) => {
    const { calls } = mockApi(routes);
    return { calls, loaded: loadDraft(new ApiClient({ baseUrl: "" }, "local"), queryClient, "c1", "r1") };
  };

  it("joins as marked over a proofread base", async () => {
    const { loaded } = load({ "GET /api/contents/c1/transcript/draft": { body: explicitDraft("r1") }, ...segmentsRoute("r1", marked) });
    expect((await loaded).joinMarked).toBe(true);
  });

  it("joins loosely when the draft was paragraphed by hand over an unproofread base, though the draft has marks", async () => {
    const { loaded } = load({ "GET /api/contents/c1/transcript/draft": { body: explicitDraft("r1") }, ...segmentsRoute("r1", SEGMENTS) });
    const draft = await loaded;
    expect(draft.segments.every((item) => item.paragraphStart !== undefined)).toBe(true);
    expect(draft.joinMarked).toBe(false);
  });

  it("joins loosely over a base committed as a loosely joined revision", async () => {
    const { loaded } = load({ "GET /api/contents/c1/transcript/draft": { body: explicitDraft("r1") }, ...segmentsRoute("r1", loose) });
    expect((await loaded).joinMarked).toBe(false);
  });

  it("decides by the old draft's own base, not the revision the editor was opened from", async () => {
    const onMarked = load({ "GET /api/contents/c1/transcript/draft": { body: explicitDraft("r0") }, ...segmentsRoute("r0", marked), ...segmentsRoute("r1", SEGMENTS) });
    expect((await onMarked.loaded).joinMarked).toBe(true);
    expect(onMarked.calls.map((call) => call.path)).not.toContain("/api/transcript/revisions/r1/segments");
    const onLoose = load({ "GET /api/contents/c1/transcript/draft": { body: explicitDraft("r0") }, ...segmentsRoute("r0", loose), ...segmentsRoute("r1", marked) });
    expect((await onLoose.loaded).joinMarked).toBe(false);
  });

  it("decides a new draft by the base it starts from", async () => {
    expect((await load({ "GET /api/contents/c1/transcript/draft": NOT_FOUND, ...segmentsRoute("r1", marked) }).loaded).joinMarked).toBe(true);
    expect((await load({ "GET /api/contents/c1/transcript/draft": NOT_FOUND, ...segmentsRoute("r1", SEGMENTS) }).loaded).joinMarked).toBe(false);
  });

  it("reads the base from the reading view's cache when it is there", async () => {
    const queryClient = createQueryClient();
    queryClient.setQueryData(contentKeys.segments("r1"), marked);
    const { calls, loaded } = load({ "GET /api/contents/c1/transcript/draft": { body: explicitDraft("r1") } }, queryClient);
    expect((await loaded).joinMarked).toBe(true);
    expect(calls.map((call) => call.path)).toEqual(["/api/contents/c1/transcript/draft"]);
  });

  it("gives sentences without an id one, keeping the ids there are", async () => {
    const segments = draftFromSegments(SEGMENTS).map((item, index) => {
      if (index === 0) return item;
      const { id: _id, ...rest } = item;
      void _id;
      return rest;
    });
    const { loaded } = load({ "GET /api/contents/c1/transcript/draft": { body: savedDraft(3, segments) }, ...BASE });
    const ids = (await loaded).segments.map((item) => item.id);
    expect(ids[0]).toBe("s1");
    expect(ids.every((id) => typeof id === "string" && id !== "")).toBe(true);
    expect(new Set(ids).size).toBe(3);
  });

  it("does not count the ids given on loading as an edit: nothing is saved and nothing can be undone", async () => {
    const segments = draftFromSegments(SEGMENTS).map(({ id: _id, ...rest }) => {
      void _id;
      return rest;
    });
    const { calls } = mockApi({ ...BASE, "GET /api/contents/c1/transcript/draft": { body: savedDraft(3, segments) }, "PUT /api/contents/c1/transcript/draft": echo(4) });
    renderEditor();
    const first = await screen.findByDisplayValue("今天讲检索。");
    // Longer than the autosave delay.
    await act(() => new Promise((resolve) => setTimeout(resolve, 1_200)));
    expect(puts(calls)).toHaveLength(0);
    expect(screen.getByTestId("draft-save-status").textContent).toBe("自动保存");
    expect((screen.getByTestId("editor-undo") as HTMLButtonElement).disabled).toBe(true);
    // The first real edit saves the sentences with the ids they were given.
    fireEvent.change(first, { target: { value: "改了" } });
    await waitFor(() => expect(puts(calls)).toHaveLength(1), { timeout: 3000 });
    const saved = (calls.find((call) => call.method === "PUT")?.body as { segments: Array<{ id?: string; text: string }> }).segments;
    expect(saved.map((item) => item.text)).toEqual(["改了", "先看向量库。", "再看重排序。"]);
    expect(saved.every((item) => typeof item.id === "string")).toBe(true);
  });
});
