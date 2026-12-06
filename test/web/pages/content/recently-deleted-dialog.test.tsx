import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import i18next from "i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FIGURE_DELETED_RETENTION_DAYS, FIGURES_PER_CONTENT_MAX } from "../../../../src/shared/defaults.ts";
import type { FigureDto, FigurePurgeResult } from "../../../../src/shared/dto/figure.ts";
import { purgeSummary, RecentlyDeletedDialog, restoreSummary, retentionLeft } from "../../../../src/web/pages/content/recently-deleted-dialog.tsx";
import { figure } from "../../../fixtures/web/figure-insert.tsx";
import { renderApp } from "../../../fixtures/web/render.tsx";

const DAY = 24 * 60 * 60 * 1000;
const RETENTION = FIGURE_DELETED_RETENTION_DAYS * DAY;

describe("retentionLeft", () => {
  const deletedAt = 1_000_000;
  it("counts whole days left by the server's rule, restorable while deletedAt + retention > now", () => {
    expect(retentionLeft(deletedAt, deletedAt)).toEqual({ kind: "days", days: FIGURE_DELETED_RETENTION_DAYS, warn: false });
    expect(retentionLeft(deletedAt, deletedAt + 2 * DAY - 1)).toEqual({ kind: "days", days: FIGURE_DELETED_RETENTION_DAYS - 2, warn: false });
    expect(retentionLeft(deletedAt, deletedAt + RETENTION - 3 * DAY)).toEqual({ kind: "days", days: 3, warn: false });
  });
  it("warns below three days, says 「不足 1 天」 in the last day, and that it is going once the time is up", () => {
    expect(retentionLeft(deletedAt, deletedAt + RETENTION - 3 * DAY + 1)).toEqual({ kind: "days", days: 2, warn: true });
    expect(retentionLeft(deletedAt, deletedAt + RETENTION - DAY)).toEqual({ kind: "days", days: 1, warn: true });
    expect(retentionLeft(deletedAt, deletedAt + RETENTION - DAY + 1)).toEqual({ kind: "lessThanDay", warn: true });
    expect(retentionLeft(deletedAt, deletedAt + RETENTION - 1)).toEqual({ kind: "lessThanDay", warn: true });
    // Exactly at the end it is no longer restorable.
    expect(retentionLeft(deletedAt, deletedAt + RETENTION)).toEqual({ kind: "expired", warn: true });
  });
});

describe("batch summaries", () => {
  const t = i18next.t.bind(i18next);
  const done = (over: Partial<{ done: string[]; live: string[]; changed: string[]; missing: string[]; failed: string[] }>) => ({ kind: "done" as const, done: [], live: [], changed: [], missing: [], failed: [], ...over });
  it("says what a purge did, and why the others were left, only with the reasons that apply", () => {
    expect(purgeSummary(done({ done: ["a", "b", "c"] }), t)).toBe("已彻底删除 3 张图片");
    expect(purgeSummary(done({ done: ["a", "b", "c"], live: ["d"], changed: ["e"] }), t)).toBe("已彻底删除 3 张图片。另有 2 张未删除：1 张已在别处恢复，1 张已被修改");
    expect(purgeSummary(done({ changed: ["e", "f"] }), t)).toBe("2 张未删除：2 张已被修改");
    expect(purgeSummary(done({ missing: ["x"] }), t)).toBeUndefined();
  });
  it("says what a restore did the same way", () => {
    expect(restoreSummary(done({ done: ["a"] }), t)).toBe("已恢复 1 张图片");
    expect(restoreSummary(done({ done: ["a"], changed: ["b"], failed: ["c"] }), t)).toBe("已恢复 1 张图片。另有 2 张未恢复：1 张已被修改，1 张恢复失败");
  });
});

/** The list and the batch routes as the server answers them; `purge` and `restore` decide each answer. */
function serve(initial: FigureDto[], handlers: { purge?: (refs: Array<{ id: string; version: number }>) => Promise<Response> | Response; restore?: (id: string, body: unknown) => Response } = {}) {
  const state = { deleted: initial, live: [] as FigureDto[], purges: [] as unknown[], restores: [] as Array<{ id: string; body: unknown }> };
  vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
    const path = String(input);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (path === "/api/contents/c1/figures") return json({ items: state.live, recentlyDeleted: state.deleted, limit: FIGURES_PER_CONTENT_MAX });
    if (path === "/api/contents/c1/figures/purge") {
      const body = JSON.parse(String(init.body)) as { figures: Array<{ id: string; version: number }> };
      state.purges.push(body);
      if (handlers.purge !== undefined) return handlers.purge(body.figures);
      const ids = body.figures.map((ref) => ref.id);
      state.deleted = state.deleted.filter((item) => !ids.includes(item.id));
      return json({ purgedIds: ids, liveIds: [], changedIds: [], missingIds: [] } satisfies FigurePurgeResult);
    }
    const restore = /^\/api\/figures\/([^/]+)\/restore$/.exec(path);
    if (restore !== null) {
      const id = restore[1] as string;
      const body = init.body === undefined ? undefined : JSON.parse(String(init.body));
      state.restores.push({ id, body });
      if (handlers.restore !== undefined) return handlers.restore(id, body);
      const found = state.deleted.find((item) => item.id === id) as FigureDto;
      state.deleted = state.deleted.filter((item) => item.id !== id);
      const { deletedAt: _gone, ...live } = found;
      state.live = [...state.live, live];
      return json(live);
    }
    return json({ error: { class: "not_found", code: "not_found", retryDisposition: "never", userMessage: "" } }, 404);
  });
  return state;
}

const now = Date.now();
const A = figure({ id: "A", source: "capture", capturedAtMs: 65_000, deletedAt: now - 2 * DAY + DAY / 4, version: 3 });
const B = figure({ id: "B", caption: "流程图", deletedAt: now - (FIGURE_DELETED_RETENTION_DAYS - 2) * DAY, version: 2 });
const C = figure({ id: "C", deletedAt: now - RETENTION + DAY / 2, version: 1 });

function show() {
  const onOpenChange = vi.fn();
  renderApp(<RecentlyDeletedDialog open onOpenChange={onOpenChange} contentId="c1" />);
  return { onOpenChange };
}

const rows = () => screen.getAllByTestId("figure-recent-row");
const chosen = () => rows().filter((row) => row.getAttribute("data-selected") === "true").map((row) => row.getAttribute("data-figure-id"));
const all = () => screen.getByTestId<HTMLInputElement>("figure-recent-all");
const restore = () => screen.getByTestId<HTMLButtonElement>("figure-recent-restore");
const purge = () => screen.getByTestId<HTMLButtonElement>("figure-recent-purge");
const toasts = () => screen.queryAllByTestId("toast").map((toast) => toast.textContent ?? "");

afterEach(() => vi.useRealTimers());

describe("RecentlyDeletedDialog", () => {
  it("lists the recently deleted with name, deletion time and days left, none selected, and says how long they stay", async () => {
    serve([A, B, C]);
    show();
    await waitFor(() => expect(rows()).toHaveLength(3));
    const dialog = screen.getByTestId("figure-recent-dialog");
    expect(dialog.textContent).toContain("图片删除后保留 30 天，到期自动彻底删除。");
    expect(dialog.textContent).toContain("3 张图片");
    expect(chosen()).toEqual([]);
    expect(all().checked).toBe(false);
    expect(all().indeterminate).toBe(false);
    expect(screen.getByTestId("figure-recent-selected").textContent).toBe("已选 0 张");
    expect(restore().disabled).toBe(true);
    expect(purge().disabled).toBe(true);
    const lefts = screen.getAllByTestId("figure-recent-left");
    expect(lefts.map((left) => left.textContent)).toEqual([`${FIGURE_DELETED_RETENTION_DAYS - 2} 天后自动删除`, "1 天后自动删除", "不足 1 天"]);
    expect(lefts.map((left) => left.getAttribute("data-warn"))).toEqual(["false", "true", "true"]);
    expect(lefts[1]?.className).toContain("text-warn");
    expect(rows()[0]?.textContent).toContain("截图 1:05");
    expect(rows()[1]?.textContent).toContain("流程图");
    expect(rows()[0]?.textContent).toMatch(/删除于 \d+月\d+日 \d{2}:\d{2}/u);
  });

  it("selects by row, check box, Shift range and a three-state 「全选」, and enables the actions with a selection", async () => {
    serve([A, B, C]);
    show();
    await waitFor(() => expect(rows()).toHaveLength(3));
    fireEvent.click(rows()[0] as HTMLElement);
    expect(all().indeterminate).toBe(true);
    expect(restore().disabled).toBe(false);
    expect(purge().disabled).toBe(false);
    fireEvent.click(within(rows()[2] as HTMLElement).getByRole("checkbox"), { shiftKey: true });
    expect(chosen()).toEqual(["A", "B", "C"]);
    expect(all().checked).toBe(true);
    fireEvent.click(all());
    expect(chosen()).toEqual([]);
    fireEvent.click(all());
    expect(screen.getByTestId("figure-recent-selected").textContent).toBe("已选 3 张");
  });

  it("confirms a purge naming the count and what is not affected, focus on 「取消」, sends the versions seen when it opened", async () => {
    let release: (response: Response) => void = () => undefined;
    const state = serve([A, B, C], { purge: () => new Promise<Response>((resolve) => (release = resolve)) });
    show();
    await waitFor(() => expect(rows()).toHaveLength(3));
    fireEvent.click(rows()[0] as HTMLElement);
    fireEvent.click(rows()[1] as HTMLElement);
    fireEvent.click(purge());
    const confirm = await screen.findByTestId("figure-recent-confirm");
    expect(within(confirm).getByText("彻底删除 2 张图片？")).toBeTruthy();
    expect(confirm.textContent).toContain("删除后无法恢复。已下载的文件、已导出的内容包和备份不受影响。");
    expect(document.activeElement).toBe(within(confirm).getByTestId("confirm-cancel"));
    const submit = within(confirm).getByTestId<HTMLButtonElement>("confirm-submit");
    expect(submit.textContent).toBe("彻底删除");
    expect(submit.className).toContain("bg-danger");
    fireEvent.click(submit);
    await waitFor(() => expect(state.purges).toHaveLength(1));
    expect(state.purges[0]).toEqual({ figures: [{ id: "A", version: 3 }, { id: "B", version: 2 }] });
    // In flight: neither 「取消」 nor Esc closes it, and the list's actions are off.
    expect(within(confirm).getByTestId<HTMLButtonElement>("confirm-cancel").disabled).toBe(true);
    fireEvent.keyDown(confirm, { key: "Escape" });
    expect(screen.getByTestId("figure-recent-confirm")).toBeTruthy();
    expect(restore().disabled).toBe(true);
    expect(purge().disabled).toBe(true);
    state.deleted = [C];
    await act(async () => release(new Response(JSON.stringify({ purgedIds: ["A"], liveIds: ["B"], changedIds: [], missingIds: [] }), { headers: { "content-type": "application/json" } })));
    await waitFor(() => expect(screen.queryByTestId("figure-recent-confirm")).toBeNull());
    await waitFor(() => expect(toasts()).toEqual([expect.stringContaining("已彻底删除 1 张图片。另有 1 张未删除：1 张已在别处恢复")]));
    // The dialog stays, with what is left and nothing selected that is gone.
    await waitFor(() => expect(rows().map((row) => row.getAttribute("data-figure-id"))).toEqual(["C"]));
    expect(chosen()).toEqual([]);
  });

  it("says when figures no longer exist, and keeps the confirmation with the reason when the purge itself failed", async () => {
    let answer = () => new Response(JSON.stringify({ purgedIds: [], liveIds: [], changedIds: [], missingIds: ["A"] }), { headers: { "content-type": "application/json" } });
    serve([A, B], { purge: () => answer() });
    show();
    await waitFor(() => expect(rows()).toHaveLength(2));
    fireEvent.click(rows()[0] as HTMLElement);
    fireEvent.click(purge());
    fireEvent.click(within(await screen.findByTestId("figure-recent-confirm")).getByTestId("confirm-submit"));
    await waitFor(() => expect(toasts()).toEqual([expect.stringContaining("有图片已不存在，列表已更新")]));
    answer = () => new Response(JSON.stringify({ error: { class: "internal", code: "internal", retryDisposition: "never", userMessage: "" } }), { status: 500, headers: { "content-type": "application/json" } });
    fireEvent.click(rows()[1] as HTMLElement);
    fireEvent.click(purge());
    const confirm = await screen.findByTestId("figure-recent-confirm");
    fireEvent.click(within(confirm).getByTestId("confirm-submit"));
    await waitFor(() => expect(within(confirm).getByTestId<HTMLButtonElement>("confirm-cancel").disabled).toBe(false));
    expect(screen.getByTestId("figure-recent-confirm")).toBeTruthy();
  });

  it("restores the selected ones one by one with their versions and says how it went, symmetric to a purge", async () => {
    const state = serve([A, B, C], {
      restore: (id, body) => {
        if (id === "B") return new Response(JSON.stringify({ error: { class: "conflict", code: "conflict.figure_changed", retryDisposition: "never", userMessage: "", details: { currentVersion: 9 } } }), { status: 409 });
        state.deleted = state.deleted.filter((item) => item.id !== id);
        return new Response(JSON.stringify({ ...A, deletedAt: undefined, id, version: (body as { version: number }).version }), { headers: { "content-type": "application/json" } });
      },
    });
    show();
    await waitFor(() => expect(rows()).toHaveLength(3));
    fireEvent.click(all());
    fireEvent.click(restore());
    await waitFor(() => expect(toasts()).toEqual([expect.stringContaining("已恢复 2 张图片。另有 1 张未恢复：1 张已被修改")]));
    expect(state.restores).toEqual([
      { id: "A", body: { version: 3 } },
      { id: "B", body: { version: 2 } },
      { id: "C", body: { version: 1 } },
    ]);
    await waitFor(() => expect(rows().map((row) => row.getAttribute("data-figure-id"))).toEqual(["B"]));
  });

  it("says why when no restore went through, and keeps the selection", async () => {
    serve([A], { restore: () => new Response(JSON.stringify({ error: { class: "internal", code: "internal", retryDisposition: "never", userMessage: "" } }), { status: 500 }) });
    show();
    await waitFor(() => expect(rows()).toHaveLength(1));
    fireEvent.click(rows()[0] as HTMLElement);
    fireEvent.click(restore());
    expect((await screen.findByTestId("figure-recent-error")).textContent).toBe("恢复失败，请重试");
    expect(chosen()).toEqual(["A"]);
  });

  it("once nothing is left says so and offers 「关闭」", async () => {
    serve([A]);
    const { onOpenChange } = show();
    await waitFor(() => expect(rows()).toHaveLength(1));
    fireEvent.click(rows()[0] as HTMLElement);
    fireEvent.click(purge());
    fireEvent.click(within(await screen.findByTestId("figure-recent-confirm")).getByTestId("confirm-submit"));
    expect((await screen.findByTestId("figure-recent-empty")).textContent).toBe("最近删除里没有图片");
    expect(toasts()).toEqual([expect.stringContaining("已彻底删除 1 张图片")]);
    fireEvent.click(screen.getByTestId("figure-recent-close"));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});
