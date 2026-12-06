import { expect, test, type Locator, type Page } from "@playwright/test";
import { transcriptSegmentPageDtoSchema } from "../../src/shared/dto/transcript.ts";
import { installMockBackend, LOCAL_CONTENT, segmentId } from "./mock-backend.ts";
import { changeFigureElsewhere, deleteFigureElsewhere, mockFigures, seedFigure } from "./mock-figures.ts";
import { SPEAKER_TEACHER, SPEAKERS_CONTENT, SPEAKERS_REVISION } from "./mock-speakers.ts";

/*
 * Downloading figures of the local video's reading view as PNG or JPG — the batch dialog from
 * the 「插入图片」 menu (reading order, selection by click, Shift range and keyboard, the
 * format remembered, preparing and cancelling, a figure deleted meanwhile), a single figure
 * from its menu and from the zoomed view — and managing the recently deleted ones: restoring
 * several, removing them for good behind a confirmation that cannot be closed while it works.
 */

test.use({ actionTimeout: 15_000 });
test.describe.configure({ timeout: 120_000 });

const LOCAL_REVISION = "01J0000000000000000000REV3";
const OUTPUTS_WIDTH_KEY = "amber.content.outputsWidth";
const FORMAT_KEY = "amber.figures.downloadFormat";
const CREATED_AT = 1_790_000_000_000;
/** One sentence every 10 s, 3 s short of the next: every sentence is a paragraph of its own. */
const SLOT_MS = 10_000;

const sid = (index: number): string => segmentId(LOCAL_REVISION, index);
const speakerSid = (index: number): string => segmentId(SPEAKERS_REVISION, index);

async function serveLecture(page: Page, count = 13): Promise<void> {
  const items = Array.from({ length: count }, (_, index) => ({
    id: sid(index),
    revisionId: LOCAL_REVISION,
    ordinal: index,
    startMs: index * SLOT_MS,
    endMs: (index + 1) * SLOT_MS - 3_000,
    text: `第 ${index + 1} 句：这一段讲插图旁边的内容。`,
    sourceSegmentIds: [],
  }));
  const revision = { id: LOCAL_REVISION, contentId: LOCAL_CONTENT, kind: "platform", language: "zh-CN", timingFidelity: "segment_only", generation: { kind: "platform" }, segmentCount: items.length, createdAt: CREATED_AT };
  await page.route(new RegExp(`/api/transcript/revisions/${LOCAL_REVISION}/segments(\\?|$)`), (route) => route.fulfill({ json: transcriptSegmentPageDtoSchema.parse({ revision, items }) }));
}

const reader = (page: Page): Locator => page.getByTestId("transcript-reader");
const figureRow = (page: Page, id: string): Locator => reader(page).locator(`[data-figure-id="${id}"]`);
const insertButton = (page: Page): Locator => page.getByTestId("figure-insert");
const downloadDialog = (page: Page): Locator => page.getByTestId("figure-download-dialog");
const cards = (page: Page): Locator => downloadDialog(page).getByTestId("figure-picker-card");
const recentDialog = (page: Page): Locator => page.getByTestId("figure-recent-dialog");
const toast = (page: Page): Locator => page.getByTestId("toast");

async function open(page: Page): Promise<void> {
  await page.setViewportSize({ width: 1600, height: 900 });
  await installMockBackend(page, { mode: "server" });
  await serveLecture(page);
  await page.addInitScript((key) => localStorage.setItem(key, "700"), OUTPUTS_WIDTH_KEY);
  await page.goto(`/contents/${LOCAL_CONTENT}?tab=transcript`);
  await expect(reader(page).locator("[data-segment-id]").first()).toBeVisible();
}

/** The figure ids of the cards, in order, and those selected. */
async function cardIds(page: Page, selectedOnly = false): Promise<string[]> {
  return cards(page).evaluateAll(
    (elements, only) => elements.filter((element) => !only || element.getAttribute("data-selected") === "true").map((element) => element.getAttribute("data-figure-id") ?? ""),
    selectedOnly,
  );
}

async function openDownloadDialog(page: Page): Promise<void> {
  await insertButton(page).click();
  await page.getByTestId("figure-insert-download").click();
  await expect(downloadDialog(page)).toBeVisible();
}

/** Three live figures whose reading order is not their time order, and one deleted. */
function seedLecture(page: Page) {
  // Anchored after the second sentence, though its time is late: the reading puts it first.
  const anchored = seedFigure(page, { contentId: LOCAL_CONTENT, source: "upload", caption: "流程图\n第二行", placement: { displayMs: 90_000, anchor: { revisionId: LOCAL_REVISION, segmentId: sid(1), side: "after" } } });
  const frame = seedFigure(page, { contentId: LOCAL_CONTENT, capturedAtMs: 45_000 });
  const plain = seedFigure(page, { contentId: LOCAL_CONTENT, source: "upload", placement: { displayMs: 75_000 } });
  const gone = seedFigure(page, { contentId: LOCAL_CONTENT, capturedAtMs: 15_000, deleted: true });
  return { anchored, frame, plain, gone };
}

test.describe("downloading figures", () => {
  test("the dialog lists every live figure in reading order, all selected; click, Shift range and keys change the selection", async ({ page }) => {
    const { anchored, frame, plain } = seedLecture(page);
    await open(page);
    await openDownloadDialog(page);
    await expect(cards(page)).toHaveCount(3);
    expect(await cardIds(page)).toEqual([anchored.id, frame.id, plain.id]);
    await expect(cards(page)).toHaveText(["流程图", "截图 0:45", "图片"]);
    expect(await cardIds(page, true)).toEqual([anchored.id, frame.id, plain.id]);
    await expect(downloadDialog(page)).toContainText("共 3 张 · 已选 3 张");
    await expect(page.getByTestId("figure-download-submit")).toHaveText("下载 3 张");
    await expect(page.getByTestId("figure-download-zip")).toHaveText("打包为 .zip");

    await page.getByTestId("figure-picker-all").uncheck();
    expect(await cardIds(page, true)).toEqual([]);
    await expect(page.getByTestId("figure-download-submit")).toBeDisabled();
    await cards(page).nth(0).click();
    await cards(page).nth(2).click({ modifiers: ["Shift"] });
    expect(await cardIds(page, true)).toEqual([anchored.id, frame.id, plain.id]);
    await cards(page).nth(1).click();
    expect(await cardIds(page, true)).toEqual([anchored.id, plain.id]);
    await expect(downloadDialog(page)).toContainText("共 3 张 · 已选 2 张");

    // By keyboard: Tab reaches each check box with a visible focus, Space toggles it.
    const checks = downloadDialog(page).getByTestId("figure-picker-check");
    await checks.nth(1).focus();
    await page.keyboard.press("Space");
    expect(await cardIds(page, true)).toEqual([anchored.id, frame.id, plain.id]);
    await page.keyboard.press("Shift+Tab");
    await expect(checks.nth(0)).toBeFocused();
    await expect(checks.nth(0)).toHaveCSS("outline-style", "solid");
    await page.keyboard.press("Space");
    expect(await cardIds(page, true)).toEqual([frame.id, plain.id]);
    await expect(page.getByTestId("figure-picker-all")).toHaveJSProperty("indeterminate", true);
    await page.keyboard.press("Escape");
    await expect(downloadDialog(page)).toHaveCount(0);
  });

  test("under 「只看」 still lists every live figure in the reading order of the whole text, and a single one downloads while moves are off", async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 900 });
    await installMockBackend(page);
    // One by the student's question (hidden by the filter), one in the teacher's turn; the
    // hidden one comes first in the text although its time is later.
    const student = seedFigure(page, { contentId: SPEAKERS_CONTENT, capturedAtMs: 41_000, placement: { displayMs: 40_000, anchor: { revisionId: SPEAKERS_REVISION, segmentId: speakerSid(2), side: "after" } } });
    const teacher = seedFigure(page, { contentId: SPEAKERS_CONTENT, capturedAtMs: 31_000, placement: { displayMs: 30_000, anchor: { revisionId: SPEAKERS_REVISION, segmentId: speakerSid(3), side: "after" } } });
    await page.goto(`/contents/${SPEAKERS_CONTENT}?tab=transcript&speaker=${SPEAKER_TEACHER}`);
    await expect(figureRow(page, teacher.id)).toBeVisible();
    await expect(figureRow(page, student.id)).toHaveCount(0);
    await openDownloadDialog(page);
    await expect(cards(page)).toHaveCount(2);
    expect(await cardIds(page)).toEqual([student.id, teacher.id]);
    await page.keyboard.press("Escape");

    await figureRow(page, teacher.id).hover();
    await figureRow(page, teacher.id).getByTestId("figure-menu").click();
    await expect(page.getByTestId("figure-menu-up")).toHaveAttribute("data-disabled", "");
    const single = page.waitForEvent("download");
    await page.getByTestId("figure-menu-download").click();
    // The browser swaps the colon, which file names on Windows cannot hold.
    expect((await single).suggestedFilename()).toMatch(/截图 0.31\.png$/u);
  });

  test("switches to JPG, remembers it, downloads several as a ZIP and one from its menu in the same format", async ({ page }) => {
    const { anchored, frame, plain } = seedLecture(page);
    await open(page);
    await openDownloadDialog(page);
    await expect(page.getByTestId("figure-download-format-hint")).toHaveText("无损转换，适合文字和截图");
    await page.getByRole("radio", { name: "JPG" }).click();
    await expect(page.getByTestId("figure-download-format-hint")).toHaveText("体积更小，透明部分填白色");
    expect(await page.evaluate((key) => localStorage.getItem(key), FORMAT_KEY)).toBe("jpeg");
    await cards(page).nth(2).click();
    const zip = page.waitForEvent("download");
    await page.getByTestId("figure-download-submit").click();
    expect((await zip).suggestedFilename()).toBe("本地上传的模拟讲座 图片.zip");
    await expect(downloadDialog(page)).toHaveCount(0);
    await expect(toast(page)).toContainText("已开始下载 本地上传的模拟讲座 图片.zip");
    expect(mockFigures(page).downloads).toEqual([{ figureIds: [anchored.id, frame.id], format: "jpeg" }]);
    void plain;

    // A single figure from its menu: the remembered format, straight away.
    const row = figureRow(page, frame.id);
    await row.hover();
    await row.getByTestId("figure-menu").click();
    const single = page.waitForEvent("download");
    await page.getByTestId("figure-menu-download").click();
    // The browser swaps the colon, which file names on Windows cannot hold.
    expect((await single).suggestedFilename()).toMatch(/^本地上传的模拟讲座 截图 0.45\.jpg$/u);
    expect(mockFigures(page).downloads.at(-1)).toEqual({ figureIds: [frame.id], format: "jpeg" });

    // And from the zoomed view, which stays open.
    await row.getByTestId("figure-zoom-open").click();
    const zoom = page.getByTestId("figure-zoom");
    await expect(zoom).toBeVisible();
    const zoomed = page.waitForEvent("download");
    await zoom.getByTestId("figure-zoom-download").click();
    expect((await zoomed).suggestedFilename()).toMatch(/^本地上传的模拟讲座 截图 0.45\.jpg$/u);
    await expect(zoom).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(zoom).toHaveCount(0);
  });

  test("shows the preparation, cancels it without a word, and drops a figure deleted meanwhile", async ({ page }) => {
    const { anchored, frame, plain } = seedLecture(page);
    await open(page);
    await openDownloadDialog(page);
    let release: () => void = () => undefined;
    mockFigures(page).holdDownloads = new Promise((resolve) => (release = resolve));
    const aborted: string[] = [];
    page.on("requestfailed", (request) => {
      if (request.url().endsWith("/figures/download")) aborted.push(request.failure()?.errorText ?? "");
    });
    await page.getByTestId("figure-download-submit").click();
    await expect(page.getByTestId("figure-download-submit")).toHaveText("正在准备…");
    await expect(page.getByTestId("figure-download-submit")).toBeDisabled();
    await expect(page.getByTestId("figure-picker-all")).toBeDisabled();
    await page.getByTestId("figure-download-cancel").click();
    await expect(page.getByTestId("figure-download-submit")).toHaveText("下载 3 张");
    release();
    mockFigures(page).holdDownloads = undefined;
    await expect.poll(() => aborted).toEqual([expect.stringContaining("ABORTED")]);
    await expect(toast(page)).toHaveCount(0);
    await expect(page.getByTestId("figure-download-error")).toHaveCount(0);
    expect(await cardIds(page, true)).toEqual([anchored.id, frame.id, plain.id]);

    // Deleted in another window before the download: said, the list read again, the selection without it.
    deleteFigureElsewhere(page, frame.id);
    await page.getByTestId("figure-download-submit").click();
    await expect(toast(page)).toContainText("有图片已被删除，列表已更新");
    await expect.poll(() => cardIds(page)).toEqual([anchored.id, plain.id]);
    expect(await cardIds(page, true)).toEqual([anchored.id, plain.id]);
    await expect(page.getByTestId("figure-download-submit")).toHaveText("下载 2 张");
  });

  test("「下载图片」 is off while there is no live figure", async ({ page }) => {
    seedFigure(page, { contentId: LOCAL_CONTENT, capturedAtMs: 15_000, deleted: true });
    await open(page);
    await insertButton(page).click();
    await expect(page.getByTestId("figure-insert-download")).toHaveText("下载图片还没有插图");
    await expect(page.getByTestId("figure-insert-download")).toHaveAttribute("data-disabled", "");
  });
});

test.describe("managing the recently deleted", () => {
  async function openManager(page: Page): Promise<void> {
    await insertButton(page).click();
    await page.getByTestId("figure-insert-recent").click();
    const item = page.getByTestId("figure-insert-manage-recent");
    // The pointer travels there in steps, as a hand does: a single jump off the submenu's trigger closes it.
    const box = (await item.boundingBox()) as { x: number; y: number; width: number; height: number };
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 12 });
    await page.mouse.down();
    await page.mouse.up();
    await expect(recentDialog(page)).toBeVisible();
  }

  test("restores several with the versions seen and says which could not be, then purges the rest behind a locked confirmation", async ({ page }) => {
    // Deleted half a day ago, so 29 whole days are left.
    mockFigures(page).clock = Date.now() - 12 * 60 * 60 * 1000;
    const first = seedFigure(page, { contentId: LOCAL_CONTENT, capturedAtMs: 15_000, deleted: true });
    const second = seedFigure(page, { contentId: LOCAL_CONTENT, source: "upload", caption: "板书", deleted: true });
    const third = seedFigure(page, { contentId: LOCAL_CONTENT, capturedAtMs: 35_000, deleted: true });
    await open(page);
    await openManager(page);
    await expect(recentDialog(page)).toContainText("图片删除后保留 30 天，到期自动彻底删除。");
    const rows = recentDialog(page).getByTestId("figure-recent-row");
    await expect(rows).toHaveCount(3);
    await expect(rows.locator('[data-selected="true"]')).toHaveCount(0);
    await expect(page.getByTestId("figure-recent-restore")).toBeDisabled();
    await expect(page.getByTestId("figure-recent-purge")).toBeDisabled();
    await expect(recentDialog(page).getByTestId("figure-recent-left").first()).toHaveText("29 天后自动删除");

    // Another window changes one of them after this list was read.
    changeFigureElsewhere(page, second.id, { caption: "改过的板书" });
    await recentDialog(page).locator(`[data-figure-id="${third.id}"]`).click();
    await recentDialog(page).locator(`[data-figure-id="${second.id}"]`).click();
    await expect(page.getByTestId("figure-recent-selected")).toHaveText("已选 2 张");
    await page.getByTestId("figure-recent-restore").click();
    await expect(toast(page).first()).toContainText("已恢复 1 张图片。另有 1 张未恢复：1 张已被修改");
    const sent = mockFigures(page).restoreBodies.map((entry) => [entry.figureId, entry.body]);
    expect(sent).toHaveLength(2);
    expect(Object.fromEntries(sent)).toEqual({ [third.id]: { version: 1 }, [second.id]: { version: 1 } });
    await expect(rows).toHaveCount(2);
    await expect(figureRow(page, third.id)).toHaveCount(1);

    // Purge the two left: the confirmation starts on 「取消」 and stays while the request runs.
    await page.getByTestId("figure-recent-all").check();
    await page.getByTestId("figure-recent-purge").click();
    const confirm = page.getByTestId("figure-recent-confirm");
    await expect(confirm).toContainText("彻底删除 2 张图片？");
    await expect(confirm).toContainText("删除后无法恢复。已下载的文件、已导出的内容包和备份不受影响。");
    await expect(confirm.getByTestId("confirm-cancel")).toBeFocused();
    let release: () => void = () => undefined;
    mockFigures(page).holdPurges = new Promise((resolve) => (release = resolve));
    await confirm.getByTestId("confirm-submit").click();
    await expect.poll(() => mockFigures(page).purges.length).toBe(1);
    await expect(confirm.getByTestId("confirm-cancel")).toBeDisabled();
    await page.keyboard.press("Escape");
    await page.mouse.click(5, 5);
    await expect(confirm).toBeVisible();
    release();
    await expect(confirm).toHaveCount(0);
    // In the list's order (newest deletion first), each at the version the confirmation was opened with.
    expect(mockFigures(page).purges[0]?.figures).toEqual([
      { id: second.id, version: 2 },
      { id: first.id, version: 1 },
    ]);
    await expect(page.getByTestId("figure-recent-empty")).toHaveText("最近删除里没有图片");
    await expect(toast(page).last()).toContainText("已彻底删除 2 张图片");
    await page.getByTestId("figure-recent-close").click();
    await expect(recentDialog(page)).toHaveCount(0);
    expect(mockFigures(page).figures.has(first.id)).toBe(false);
  });

  test("a figure deleted in this view and removed for good loses its 「已删除 · 撤销」", async ({ page }) => {
    const frame = seedFigure(page, { contentId: LOCAL_CONTENT, capturedAtMs: 25_000 });
    await open(page);
    const row = figureRow(page, frame.id);
    await row.hover();
    await row.getByTestId("figure-menu").click();
    await page.getByTestId("figure-menu-delete").click();
    await expect(reader(page).getByTestId("figure-deleted")).toHaveCount(1);
    await openManager(page);
    await page.getByTestId("figure-recent-all").check();
    await page.getByTestId("figure-recent-purge").click();
    await page.getByTestId("figure-recent-confirm").getByTestId("confirm-submit").click();
    await expect(page.getByTestId("figure-recent-empty")).toBeVisible();
    await page.getByTestId("figure-recent-close").click();
    await expect(reader(page).getByTestId("figure-deleted")).toHaveCount(0);
  });
});
