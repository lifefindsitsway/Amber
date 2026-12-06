import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FIGURE_DOWNLOAD_MAX_BYTES, FIGURES_PER_CONTENT_MAX } from "../../../../src/shared/defaults.ts";
import type { FigureDto } from "../../../../src/shared/dto/figure.ts";
import type { ExportedFile } from "../../../../src/web/api/client.ts";
import { FigureDownloadDialog } from "../../../../src/web/pages/content/figure-download-dialog.tsx";
import { FIGURE_DOWNLOAD_FORMAT_KEY } from "../../../../src/web/pages/content/figure-download.ts";
import { fakeShell } from "../../../fixtures/web/desktop-bridge.ts";
import { figure } from "../../../fixtures/web/figure-insert.tsx";
import { renderApp } from "../../../fixtures/web/render.tsx";

const saver = vi.hoisted(() => ({ save: vi.fn<(file: ExportedFile) => Promise<string | undefined>>() }));
vi.mock("../../../../src/web/export/export-saver.ts", () => ({ exportSaver: () => ({ save: (file: ExportedFile) => saver.save(file) }) }));
vi.mock("../../../../src/web/desktop/bridge.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ...(await import("../../../fixtures/web/desktop-bridge.ts")).fakeBridge,
}));

interface Sent {
  body: { figureIds: string[]; format: string };
  signal: AbortSignal | undefined;
}

/**
 * The figure routes the dialog reads: the list (changeable between reads) and the download,
 * answered by `answer` (the default saves an image or a ZIP named by the server).
 */
function serve(initial: FigureDto[], answer?: (sent: Sent) => Promise<Response> | Response) {
  const state = { items: initial, listReads: 0, downloads: [] as Sent[] };
  vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
    const path = String(input);
    if (path === "/api/contents/c1/figures") {
      state.listReads += 1;
      return new Response(JSON.stringify({ items: state.items, recentlyDeleted: [], limit: FIGURES_PER_CONTENT_MAX }), { headers: { "content-type": "application/json" } });
    }
    if (path === "/api/contents/c1/figures/download" && init.method === "POST") {
      const sent = { body: JSON.parse(String(init.body)) as Sent["body"], signal: init.signal ?? undefined };
      state.downloads.push(sent);
      if (answer !== undefined) return answer(sent);
      return fileReply(sent.body.figureIds.length === 1 ? "image/png" : "application/zip", sent.body.figureIds.length === 1 ? "讲座 截图 0:05.png" : "讲座 图片.zip");
    }
    // Thumbnails: refused, so every card shows its placeholder.
    return new Response(JSON.stringify({ error: { class: "not_found", code: "not_found", retryDisposition: "never", userMessage: "" } }), { status: 404, headers: { "content-type": "application/json" } });
  });
  return state;
}

function fileReply(type: string, filename: string): Response {
  return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": type, "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(filename)}` } });
}

function errorReply(status: number, code: string, klass: string, userMessage = "", details?: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ error: { class: klass, code, retryDisposition: "never", userMessage, ...(details === undefined ? {} : { details }) } }), { status, headers: { "content-type": "application/json" } });
}

const A = figure({ id: "A", source: "capture", capturedAtMs: 5_000, placement: { displayMs: 5_000, anchor: null, sortKey: 0 } });
const B = figure({ id: "B", caption: "第二张\n更多", placement: { displayMs: 20_000, anchor: null, sortKey: 0 } });
const C = figure({ id: "C", placement: { displayMs: 10_000, anchor: null, sortKey: 0 } });
const D = figure({ id: "D", placement: { displayMs: 1_000, anchor: null, sortKey: 0 } });

/** Opens the dialog; `placed` is the reading view's order (`null`: no reading view). */
function show(placed: readonly string[] | null = ["B", "A", "C"]) {
  const onOpenChange = vi.fn();
  renderApp(<FigureDownloadDialog open onOpenChange={onOpenChange} contentId="c1" placedIds={() => placed ?? undefined} />);
  return { onOpenChange };
}

const cards = () => screen.getAllByTestId("figure-picker-card");
const ids = () => cards().map((card) => card.getAttribute("data-figure-id"));
const chosen = () => cards().filter((card) => card.getAttribute("data-selected") === "true").map((card) => card.getAttribute("data-figure-id"));
const selectAll = () => screen.getByTestId<HTMLInputElement>("figure-picker-all");
const submit = () => screen.getByTestId<HTMLButtonElement>("figure-download-submit");

afterEach(() => {
  localStorage.clear();
  saver.save.mockReset();
});

describe("FigureDownloadDialog", () => {
  it("lists every live figure in reading order with its name, all selected at first, and counts them", async () => {
    serve([A, B, C, D]);
    show();
    await waitFor(() => expect(cards()).toHaveLength(4));
    // The reading's order of the whole text, then `D`, which has no place there.
    expect(ids()).toEqual(["B", "A", "C", "D"]);
    expect(cards().map((card) => card.textContent)).toEqual(["第二张", "截图 0:05", "图片", "图片"]);
    expect(chosen()).toEqual(["B", "A", "C", "D"]);
    expect(selectAll().checked).toBe(true);
    expect(screen.getByText("共 4 张 · 已选 4 张")).toBeTruthy();
    expect(screen.getByText("按原文顺序")).toBeTruthy();
    expect(submit().textContent).toBe("下载 4 张");
    expect(screen.getByTestId("figure-download-zip").textContent).toBe("打包为 .zip");
    // A thumbnail that failed to load still leaves its card selectable.
    await waitFor(() => expect(screen.getAllByTestId("figure-thumbnail").every((thumb) => thumb.getAttribute("data-status") === "failed")).toBe(true));
  });

  it("orders by time without a reading view", async () => {
    serve([A, B, C, D]);
    show(null);
    await waitFor(() => expect(ids()).toEqual(["D", "A", "C", "B"]));
  });

  it("toggles by card and by check box, takes Shift ranges, and has a three-state 「全选」", async () => {
    serve([A, B, C, D]);
    show();
    await waitFor(() => expect(cards()).toHaveLength(4));
    fireEvent.click(selectAll());
    expect(chosen()).toEqual([]);
    expect(submit().disabled).toBe(true);
    expect(screen.queryByTestId("figure-download-zip")).toBeNull();
    fireEvent.click(cards()[0] as HTMLElement);
    expect(chosen()).toEqual(["B"]);
    expect(selectAll().indeterminate).toBe(true);
    expect(selectAll().checked).toBe(false);
    expect(submit().textContent).toBe("下载 1 张");
    // Shift+click: everything from the last toggled card to this one takes this one's new state.
    fireEvent.click(cards()[2] as HTMLElement, { shiftKey: true });
    expect(chosen()).toEqual(["B", "A", "C"]);
    fireEvent.click(within(cards()[1] as HTMLElement).getByRole("checkbox", { name: "选择截图 0:05" }));
    expect(chosen()).toEqual(["B", "C"]);
    fireEvent.click(within(cards()[3] as HTMLElement).getByTestId("figure-picker-check"), { shiftKey: true });
    expect(chosen()).toEqual(["B", "A", "C", "D"]);
    expect(selectAll().checked).toBe(true);
    expect(selectAll().indeterminate).toBe(false);
    // From some to all.
    fireEvent.click(cards()[0] as HTMLElement);
    fireEvent.click(selectAll());
    expect(chosen()).toEqual(["B", "A", "C", "D"]);
  });

  it("names every check box for the keyboard and keeps them in the tab order", async () => {
    serve([A, B]);
    show(["A", "B"]);
    await waitFor(() => expect(cards()).toHaveLength(2));
    const boxes = screen.getAllByTestId<HTMLInputElement>("figure-picker-check");
    expect(boxes.map((box) => box.getAttribute("aria-label"))).toEqual(["选择截图 0:05", "选择第二张"]);
    expect(boxes.every((box) => box.tabIndex === 0 && !box.disabled)).toBe(true);
  });

  it("switches between PNG and JPG with their hints, remembers the choice and sends it", async () => {
    const state = serve([A, B]);
    saver.save.mockResolvedValue("讲座 图片.zip");
    show(["A", "B"]);
    await waitFor(() => expect(cards()).toHaveLength(2));
    const group = screen.getByRole("radiogroup", { name: "格式" });
    expect(within(group).getByRole("radio", { name: "PNG" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByTestId("figure-download-format-hint").textContent).toBe("无损转换，适合文字和截图");
    fireEvent.click(within(group).getByRole("radio", { name: "JPG" }));
    expect(screen.getByTestId("figure-download-format-hint").textContent).toBe("体积更小，透明部分填白色");
    expect(localStorage.getItem(FIGURE_DOWNLOAD_FORMAT_KEY)).toBe("jpeg");
    fireEvent.click(submit());
    await waitFor(() => expect(state.downloads).toHaveLength(1));
    expect(state.downloads[0]?.body).toEqual({ figureIds: ["A", "B"], format: "jpeg" });
  });

  it("opens with the remembered format", async () => {
    localStorage.setItem(FIGURE_DOWNLOAD_FORMAT_KEY, "jpeg");
    serve([A]);
    show(["A"]);
    await waitFor(() => expect(cards()).toHaveLength(1));
    expect(screen.getByRole("radio", { name: "JPG" }).getAttribute("aria-checked")).toBe("true");
  });

  it("saves one figure as an image, closes and says the download started in the browser", async () => {
    const state = serve([A, B]);
    saver.save.mockImplementation(async (file) => file.filename);
    const { onOpenChange } = show(["A", "B"]);
    await waitFor(() => expect(cards()).toHaveLength(2));
    fireEvent.click(cards()[1] as HTMLElement);
    fireEvent.click(submit());
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(state.downloads[0]?.body).toEqual({ figureIds: ["A"], format: "png" });
    const file = saver.save.mock.calls[0]?.[0];
    expect(file?.filename).toBe("讲座 截图 0:05.png");
    expect(file?.blob.type).toBe("image/png");
    expect((await screen.findByTestId("toast")).textContent).toContain("已开始下载 讲座 截图 0:05.png");
  });

  it("in the desktop client says where it saved, under the name chosen in the save dialog", async () => {
    fakeShell.desktop = true;
    serve([A, B]);
    saver.save.mockResolvedValue("改过的名字.zip");
    const { onOpenChange } = show(["A", "B"]);
    await waitFor(() => expect(cards()).toHaveLength(2));
    fireEvent.click(submit());
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(saver.save.mock.calls[0]?.[0].blob.type).toBe("application/zip");
    expect((await screen.findByTestId("toast")).textContent).toContain("已保存 改过的名字.zip");
  });

  it("refuses a reply that is not the kind of file asked for", async () => {
    serve([A, B], () => fileReply("text/html", "x.zip"));
    show(["A", "B"]);
    await waitFor(() => expect(cards()).toHaveLength(2));
    fireEvent.click(submit());
    expect((await screen.findByTestId("figure-download-error")).textContent).toBe("下载失败，请重试");
    expect(saver.save).not.toHaveBeenCalled();
  });

  it("while preparing shows so and turns everything else off; 「取消」 stops the request without a word and keeps the choice", async () => {
    let release: (response: Response) => void = () => undefined;
    const state = serve([A, B, C], (sent) => new Promise<Response>((resolve, reject) => {
      release = resolve;
      sent.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    }));
    const { onOpenChange } = show();
    await waitFor(() => expect(cards()).toHaveLength(3));
    fireEvent.click(cards()[2] as HTMLElement);
    fireEvent.click(submit());
    await waitFor(() => expect(submit().textContent).toBe("正在准备…"));
    expect(submit().disabled).toBe(true);
    expect(selectAll().disabled).toBe(true);
    expect(screen.getAllByTestId<HTMLInputElement>("figure-picker-check").every((box) => box.disabled)).toBe(true);
    expect(screen.getAllByRole("radio").every((radio) => radio.getAttribute("aria-disabled") === "true")).toBe(true);
    fireEvent.click(screen.getByTestId("figure-download-cancel"));
    await waitFor(() => expect(submit().textContent).toBe("下载 2 张"));
    expect(state.downloads[0]?.signal?.aborted).toBe(true);
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.queryByTestId("figure-download-error")).toBeNull();
    expect(screen.queryByTestId("toast")).toBeNull();
    expect(chosen()).toEqual(["B", "A"]);
    void release;
  });

  it("offers no 「取消」 once the file is here and being saved; closing the save dialog keeps the dialog without a word", async () => {
    serve([A, B]);
    let finish: (name: string | undefined) => void = () => undefined;
    saver.save.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    const { onOpenChange } = show(["A", "B"]);
    await waitFor(() => expect(cards()).toHaveLength(2));
    fireEvent.click(submit());
    await waitFor(() => expect(saver.save).toHaveBeenCalled());
    expect(screen.queryByTestId("figure-download-cancel")).toBeNull();
    await act(async () => finish(undefined));
    await waitFor(() => expect(submit().textContent).toBe("下载 2 张"));
    expect(screen.getByTestId("figure-download-cancel")).toBeTruthy();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.queryByTestId("toast")).toBeNull();
    expect(screen.queryByTestId("figure-download-error")).toBeNull();
  });

  it("when a figure was deleted meanwhile says so, reads the list again and drops it from the selection", async () => {
    const state = serve([A, B, C], () => {
      state.items = [A, C];
      return errorReply(404, "not_found", "not_found");
    });
    show();
    await waitFor(() => expect(cards()).toHaveLength(3));
    const reads = state.listReads;
    fireEvent.click(submit());
    expect((await screen.findByTestId("toast")).textContent).toContain("有图片已被删除，列表已更新");
    await waitFor(() => expect(ids()).toEqual(["A", "C"]));
    expect(state.listReads).toBeGreaterThan(reads);
    expect(chosen()).toEqual(["A", "C"]);
    expect(submit().textContent).toBe("下载 2 张");
    expect(screen.queryByTestId("figure-download-error")).toBeNull();
  });

  it("says the server's words when the result is too large, and ours for any other failure, keeping the selection", async () => {
    let reply = errorReply(400, "invalid_request.figure_download_too_large", "invalid_request", "所选图片转换后超过 256 MB，请分批下载", { limit: FIGURE_DOWNLOAD_MAX_BYTES });
    serve([A, B], () => reply);
    show(["A", "B"]);
    await waitFor(() => expect(cards()).toHaveLength(2));
    fireEvent.click(submit());
    expect((await screen.findByTestId("figure-download-error")).textContent).toBe("所选图片转换后超过 256 MB，请分批下载");
    reply = errorReply(500, "internal", "internal");
    fireEvent.click(submit());
    await waitFor(() => expect(screen.getByTestId("figure-download-error").textContent).toBe("下载失败，请重试"));
    expect(chosen()).toEqual(["A", "B"]);
  });

  it("says when there is no figure", async () => {
    serve([]);
    show([]);
    expect((await screen.findByTestId("figure-download-empty")).textContent).toBe("还没有插图");
    expect(submit().disabled).toBe(true);
  });
});
