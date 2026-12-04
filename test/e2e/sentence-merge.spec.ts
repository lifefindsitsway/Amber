import { expect, test, type Locator, type Page } from "@playwright/test";
import { TWO_STEP_GUARD_MS } from "../../src/shared/defaults.ts";
import { installMockBackend, segmentId } from "./mock-backend.ts";
import { SPEAKER_STUDENT, SPEAKER_TEACHER, SPEAKERS_CONTENT, SPEAKERS_REVISION, speakersRequests, type SpeakerSequence } from "./mock-speakers.ts";

/*
 * Joining sentences and removing empty lines in the transcript editor, with real keys: Backspace
 * in an empty line or at the very start of a sentence joins it into the one before; modifiers,
 * a selection, a held key and an input method composing keep the input's own Backspace. An
 * empty line shows a placeholder and two quiet actions inside its input, which move nothing;
 * a notice counts the empty lines and removes them. Undo takes a step back at once only while
 * nothing changed after it.
 */

test.use({ actionTimeout: 15_000 });

const READER = `/contents/${SPEAKERS_CONTENT}?tab=transcript`;
const T = SPEAKER_TEACHER;
const S = SPEAKER_STUDENT;

const rows = (page: Page): Locator => page.getByTestId("sentence-rows");
const row = (page: Page, index: number): Locator => rows(page).locator(`:scope > [data-sentence-index="${index}"]`);
const area = (page: Page, index: number): Locator => row(page, index).locator("textarea");
const rowCount = (page: Page): Locator => rows(page).locator(":scope > [data-sentence-index]");
const status = (page: Page): Locator => page.getByTestId("paragraph-status");

function lecture(page: Page, sequence: SpeakerSequence, texts: Record<number, string> = {}) {
  const state = speakersRequests(page);
  state.sequence = sequence;
  state.texts = texts;
  return state;
}

async function openEditor(page: Page): Promise<void> {
  await page.goto(READER);
  await expect(page.getByTestId("transcript-reader").locator("[data-segment-id]").first()).toBeVisible({ timeout: 15_000 });
  await page.getByTestId("transcript-edit").click();
  await expect(rows(page)).toHaveAttribute("data-initial-scroll", /.+/);
}

/** Puts the caret (or a selection) into the sentence at `index`. */
async function caret(page: Page, index: number, start: number, end = start): Promise<void> {
  await area(page, index).focus();
  await area(page, index).evaluate((element: HTMLTextAreaElement, [from, to]) => element.setSelectionRange(from, to), [start, end] as const);
}

/** The sentence index and caret of the focused input, if a sentence's. */
const focused = (page: Page): Promise<{ index: number; caret: number } | undefined> =>
  page.evaluate(() => {
    const active = document.activeElement;
    if (!(active instanceof HTMLTextAreaElement)) return undefined;
    const holder = active.closest<HTMLElement>("[data-sentence-index]");
    return holder === null ? undefined : { index: Number(holder.dataset["sentenceIndex"]), caret: active.selectionStart };
  });

const texts = (page: Page): Promise<string[]> => rows(page).locator(":scope > [data-sentence-index] textarea").evaluateAll((areas) => areas.map((item) => (item as HTMLTextAreaElement).value));

test("Backspace joins an empty line into the sentence before, and one at the very start of a sentence; Ctrl+Z takes a step back", async ({ page }) => {
  await installMockBackend(page);
  const state = lecture(page, [T, T, T, T, S], { 1: "" });
  await openEditor(page);
  await expect(rowCount(page)).toHaveCount(5);
  await expect(area(page, 1)).toHaveAttribute("placeholder", "此行没有文字");

  await caret(page, 1, 0);
  await page.keyboard.press("Backspace");
  await expect(rowCount(page)).toHaveCount(4);
  await expect.poll(() => focused(page)).toEqual({ index: 0, caret: "第 1 句发言人模拟字幕。".length });
  await expect(status(page)).toHaveText(/已并句/);

  // At the very start of 第 3 句 (now the second row): joined into 第 1 句, the caret at the seam.
  await caret(page, 1, 0);
  await page.keyboard.press("Backspace");
  await expect(rowCount(page)).toHaveCount(3);
  await expect(area(page, 0)).toHaveValue("第 1 句发言人模拟字幕。第 3 句发言人模拟字幕。");
  await expect.poll(() => focused(page)).toEqual({ index: 0, caret: "第 1 句发言人模拟字幕。".length });
  await expect.poll(() => state.draft?.segments.length).toBe(3);
  expect(state.draft?.segments[0]).toMatchObject({
    id: segmentId(SPEAKERS_REVISION, 0),
    startMs: 0,
    endMs: 29_500,
    sourceSegmentIds: [0, 1, 2].map((index) => segmentId(SPEAKERS_REVISION, index)),
  });

  // Nothing changed since: Ctrl+Z takes the steps back one at a time.
  await page.keyboard.press("Control+z");
  await expect(rowCount(page)).toHaveCount(4);
  await page.keyboard.press("Control+z");
  await expect(rowCount(page)).toHaveCount(5);
  await expect(area(page, 1)).toHaveValue("");
});

test("modifiers, a selection, a held key and an input method keep the input's own Backspace; a refused join says why", async ({ page }) => {
  await installMockBackend(page);
  lecture(page, [T, T, T, S, S], { 1: "alpha beta", 2: "ab" });
  await openEditor(page);

  // Ctrl+Backspace deletes a word, at the start it joins nothing.
  await caret(page, 1, "alpha beta".length);
  await page.keyboard.press("Control+Backspace");
  await expect(area(page, 1)).toHaveValue("alpha ");
  await caret(page, 1, 0);
  await page.keyboard.press("Control+Backspace");
  await page.keyboard.press("Shift+Backspace");
  await page.keyboard.press("Alt+Backspace");
  await expect(rowCount(page)).toHaveCount(5);

  // A selection from the start is deleted, nothing is joined.
  await caret(page, 1, 0, 2);
  await page.keyboard.press("Backspace");
  await expect(area(page, 1)).toHaveValue("pha ");
  await expect(rowCount(page)).toHaveCount(5);

  // Held down: the line empties, and the repeats that reach its start join nothing.
  await caret(page, 2, 2);
  await page.keyboard.down("Backspace");
  await page.keyboard.down("Backspace");
  await page.keyboard.down("Backspace");
  await page.keyboard.down("Backspace");
  await page.keyboard.up("Backspace");
  await expect(area(page, 2)).toHaveValue("");
  await expect(rowCount(page)).toHaveCount(5);

  // While an input method composes, Backspace is the composition's.
  const pressed = (composing: boolean, keyCode?: number) =>
    area(page, 2).evaluate((element: HTMLTextAreaElement, init) => {
      element.focus();
      const event = new KeyboardEvent("keydown", { key: "Backspace", code: "Backspace", bubbles: true, cancelable: true, isComposing: init.composing, ...(init.keyCode === undefined ? {} : { keyCode: init.keyCode }) });
      element.dispatchEvent(event);
      return event.defaultPrevented;
    }, { composing, ...(keyCode === undefined ? {} : { keyCode }) });
  expect(await pressed(true)).toBe(false);
  expect(await pressed(false, 229)).toBe(false);
  await expect(rowCount(page)).toHaveCount(5);
  // The same key outside a composition joins the empty line.
  expect(await pressed(false)).toBe(true);
  await expect(rowCount(page)).toHaveCount(4);

  // 第 4 句 is the student's, the one before the teacher's: refused, said, and the key does what it does.
  await caret(page, 2, 0);
  await page.keyboard.press("Backspace");
  await expect(rowCount(page)).toHaveCount(4);
  await expect(status(page)).toHaveText(/两句的发言人不同，不能并句/);
});

test("an empty line: placeholder and actions inside its input, nothing moves when a line is emptied, and the rows with text keep their layout", async ({ page }) => {
  await installMockBackend(page);
  lecture(page, [T, T, T, S, S], { 2: "短句" });
  await openEditor(page);

  // A row with text is laid out exactly as with the input placed directly in the row.
  const layout = await row(page, 1).evaluate((item) => {
    const input = item.querySelector("textarea") as HTMLTextAreaElement;
    const holder = input.parentElement as HTMLElement;
    const clone = item.cloneNode(true) as HTMLElement;
    clone.removeAttribute("data-sentence-index");
    item.after(clone);
    const cloned = clone.querySelector("textarea") as HTMLTextAreaElement;
    cloned.value = input.value;
    const cloneHolder = cloned.parentElement as HTMLElement;
    cloneHolder.replaceWith(cloned);
    const box = (element: Element, origin: Element) => {
      const rect = element.getBoundingClientRect();
      const base = origin.getBoundingClientRect();
      return { left: rect.left - base.left, top: rect.top - base.top, width: rect.width, height: rect.height };
    };
    const result = { wrapped: box(input, item), direct: box(cloned, clone), rowHeight: item.getBoundingClientRect().height, holderClass: holder.className };
    clone.remove();
    return result;
  });
  expect(layout.holderClass).toContain("relative");
  expect(layout.wrapped).toEqual(layout.direct);
  // The input still decides the row's height: the same space below it as above, no line box gap.
  expect(layout.rowHeight).toBe(layout.wrapped.top * 2 + layout.wrapped.height);

  // Emptying a one-line sentence changes neither its input's nor its row's height (measured with
  // the row active either way, its actions shown under it).
  await caret(page, 2, 0, 2);
  await expect(row(page, 2).getByTestId("row-actions")).toBeVisible();
  const before = { input: await area(page, 2).boundingBox(), row: await row(page, 2).boundingBox(), next: await row(page, 3).boundingBox() };
  await page.keyboard.press("Backspace");
  await expect(area(page, 2)).toHaveValue("");
  const actions = row(page, 2).getByTestId("empty-line-actions");
  await expect(actions).toBeVisible();
  const after = { input: await area(page, 2).boundingBox(), row: await row(page, 2).boundingBox(), next: await row(page, 3).boundingBox() };
  expect(after.input?.height).toBe(before.input?.height);
  expect(after.row?.height).toBe(before.row?.height);
  expect(after.next?.y).toBe(before.next?.y);
  // The actions sit inside the input, clear of the placeholder at its left.
  const inside = await actions.boundingBox();
  const input = after.input;
  expect(inside !== null && input !== null).toBe(true);
  if (inside !== null && input !== null) {
    expect(inside.y).toBeGreaterThanOrEqual(input.y);
    expect(inside.y + inside.height).toBeLessThanOrEqual(input.y + input.height);
    expect(inside.x + inside.width).toBeLessThanOrEqual(input.x + input.width);
  }
  await expect(row(page, 2).getByTestId("empty-line-merge")).toHaveText("并入上一句");
  await expect(row(page, 2).getByTestId("empty-line-remove")).toHaveText("删除空行");
  await expect(page.getByTestId("empty-lines-notice")).toContainText("有 1 个空行");

  // The active sentence's actions offer the join too, next to the paragraph and split actions.
  await caret(page, 1, 0);
  await expect(row(page, 1).getByTestId("merge-action")).toHaveText("并入上一句");
  await expect(row(page, 1).getByTestId("paragraph-control")).toBeVisible();
  await caret(page, 3, 0);
  await expect(row(page, 3).getByTestId("merge-action")).toBeDisabled();
  await expect(row(page, 3).getByTestId("merge-blocked")).toHaveText("两句的发言人不同，不能并句");

  // The empty line's own actions: remove it, the caret going to the end of the one before.
  await row(page, 2).getByTestId("empty-line-remove").click();
  await expect(rowCount(page)).toHaveCount(4);
  await expect.poll(() => focused(page)).toEqual({ index: 1, caret: "第 2 句发言人模拟字幕。".length });
  await expect(page.getByTestId("empty-lines-notice")).toHaveCount(0);
});

test("a narrow window keeps the empty line's actions inside its input, as icons", async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 800 });
  await installMockBackend(page);
  lecture(page, [T, T, T], { 1: "" });
  // One column: the outputs are a tab of their own.
  await page.goto(READER);
  await page.getByRole("tab", { name: "产出物" }).click();
  await expect(page.getByTestId("transcript-reader").locator("[data-segment-id]").first()).toBeVisible({ timeout: 15_000 });
  await page.getByTestId("transcript-edit").click();
  await expect(rows(page)).toHaveAttribute("data-initial-scroll", /.+/);
  // Below 400 px of input the labels are read out but not shown.
  const narrow = await area(page, 1).evaluate((element) => (element.parentElement?.getBoundingClientRect().width ?? 0) < 400);
  const label = row(page, 1).getByTestId("empty-line-merge").locator("span").first();
  expect(await label.evaluate((element) => getComputedStyle(element).position === "absolute")).toBe(narrow);
  const input = await area(page, 1).boundingBox();
  const actions = await row(page, 1).getByTestId("empty-line-actions").boundingBox();
  expect(input !== null && actions !== null).toBe(true);
  if (input !== null && actions !== null) {
    expect(actions.x).toBeGreaterThan(input.x);
    expect(actions.x + actions.width).toBeLessThanOrEqual(input.x + input.width);
    expect(actions.y + actions.height).toBeLessThanOrEqual(input.y + input.height);
  }
});

test("the notice removes the empty lines a filter shows, and only those", async ({ page }) => {
  await installMockBackend(page);
  const state = lecture(page, [T, T, S, S, T], { 1: "", 3: " " });
  await openEditor(page);
  await expect(page.getByTestId("empty-lines-notice")).toContainText("有 2 个空行");
  await page.getByTestId("speaker-filter").click();
  await page.getByTestId(`speaker-filter-speaker-${S}`).click();
  await expect(page.getByTestId("empty-lines-notice")).toContainText("当前筛选中有 1 个空行");
  await page.getByTestId("empty-lines-remove").click();
  await expect(page.getByTestId("empty-lines-notice")).toHaveCount(0);
  await page.getByTestId("speaker-filter-clear").click();
  await expect(rowCount(page)).toHaveCount(4);
  await expect(page.getByTestId("empty-lines-notice")).toContainText("有 1 个空行");
  await expect.poll(() => state.draft?.segments.map((segment) => segment.id)).toEqual([0, 1, 2, 4].map((index) => segmentId(SPEAKERS_REVISION, index)));
});

test("after typing, Ctrl+Z is the input's and the toolbar asks twice before dropping the typing", async ({ page }) => {
  await installMockBackend(page);
  lecture(page, [T, T, T], { 1: "" });
  await openEditor(page);
  await caret(page, 1, 0);
  await page.keyboard.press("Backspace");
  await expect(rowCount(page)).toHaveCount(2);
  await caret(page, 1, 0);
  await page.keyboard.type("新");
  await expect(area(page, 1)).toHaveValue("新第 3 句发言人模拟字幕。");
  // The input's own undo: the typing goes, the join stays.
  await page.keyboard.press("Control+z");
  await expect(rowCount(page)).toHaveCount(2);
  const undo = page.getByTestId("editor-undo");
  await undo.click();
  await expect(undo).toHaveAccessibleName("撤销并丢弃之后的修改");
  await expect(rowCount(page)).toHaveCount(2);
  await page.waitForTimeout(TWO_STEP_GUARD_MS + 50);
  await undo.click();
  await expect(rowCount(page)).toHaveCount(3);
  expect(await texts(page)).toEqual(["第 1 句发言人模拟字幕。", "", "第 3 句发言人模拟字幕。"]);
});
