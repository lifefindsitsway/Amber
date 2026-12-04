import { expect, test, type Locator, type Page } from "@playwright/test";
import { BREAKPOINT_SINGLE_PX, CONTENT_DESCRIPTION_MAX_CHARS } from "../../src/shared/defaults.ts";
import { THEMES } from "../../src/shared/dto/settings.ts";
import { installMockBackend, LOCAL_CONTENT } from "./mock-backend.ts";
import { descriptionContentId, descriptionState, type DescriptionLecture } from "./mock-description.ts";
import { setTheme } from "./mock-usage.ts";

/*
 * A platform video's own description under the content page's title: how it reads collapsed
 * and expanded, when links appear, and 「获取简介」 / 「重新获取简介」 with every answer the
 * server can give, none of which may disturb playback, a chat draft or the reading position.
 */

test.use({ actionTimeout: 10_000 });

const OUTPUTS_WIDTH_KEY = "amber.content.outputsWidth";
const SWAPPED_KEY = "amber.content.swapped";

/** One sentence with a link: it fits, so its link shows without expanding. */
const ONE_SENTENCE = "本期讲检索增强生成的基本思路，课件见 https://example.com/rag-slides 。";
const ONE_SENTENCE_URL = "https://example.com/rag-slides";
/** Shaped like a real course description: paragraphs of Chinese with a link in the middle; 22 lines. */
const LONG_URL = "https://example.com/course/ml-intro/lecture-4?from=bilibili";
const LONG_LINES = [
  "【课程简介】",
  "本课程是《机器学习导论》的第四讲，主题是检索增强生成。",
  "我们从一个最朴素的问答系统出发，看看它为什么会“一本正经地胡说八道”。",
  "",
  "【本讲内容】",
  "1. 为什么大模型需要外部知识",
  "2. 向量检索的基本原理与常见的索引结构",
  "3. 切分、召回与重排序：每一步都会丢掉什么",
  "4. 评测：怎样知道检索真的帮上了忙",
  "",
  `课件下载：${LONG_URL}`,
  "课后习题与参考答案会在下周一更新。",
  "",
  "【参考资料】",
  "- 《信息检索导论》第六章",
  "- 课程讨论区里的精华帖",
  "- 往期直播回放（见合集）",
  "",
  "【说明】",
  "本视频仅供学习交流，转载请注明出处。",
  "如有错误欢迎在评论区指出，我们会在下一期勘误。",
  "感谢大家的支持！",
];
const LONG = LONG_LINES.join("\n");
/** Seven lines, two http(s) links, and two things that look like links but must not become one. */
const SEVEN_URLS = ["https://github.com/example/rag-demo", "http://forum.example.org/t/42"];
const SEVEN = [
  "示例代码与数据集：",
  `GitHub：${SEVEN_URLS[0]}`,
  `讨论区：${SEVEN_URLS[1]}`,
  "不是链接：javascript:alert(1)",
  "也不是：ftp://files.example.com/a.zip",
  "欢迎提交问题。",
  "下期见。",
].join("\n");
const TRUNCATED = Array.from({ length: 40 }, (_, index) => `第 ${index + 1} 段：这是一段很长的简介文字，用来撑满简介区域。`).join("\n");
const TRUNCATED_NOTE = `原简介较长，这里只保留了前 ${CONTENT_DESCRIPTION_MAX_CHARS} 个字符`;
const FETCHING = "正在获取简介…";
const EMPTY = "原平台没有为这个视频填写简介";
const UNKNOWN = "这次没能读到简介，可稍后重试";
const UNREACHABLE = "暂时无法连接原平台，请稍后重试";
const SOURCE_UNREACHABLE = { error: { status: 503, class: "source_unreachable", code: "source_unreachable", userMessage: UNREACHABLE } } as const;

const description = (page: Page): Locator => page.getByTestId("content-description");
const descriptionText = (page: Page): Locator => page.getByTestId("content-description-text");
const toggle = (page: Page): Locator => page.getByTestId("content-description-toggle");
const status = (page: Page): Locator => page.getByTestId("content-description-status");
const fetchButton = (page: Page): Locator => page.getByTestId("content-description-fetch");
const toggleRow = (page: Page): Locator => page.getByTestId("content-description-toggle-row");

/** Sets up description lecture `n` for this browser context; it is read when the page asks for it. */
function lecture(page: Page, n: number, setup: Partial<DescriptionLecture> = {}): DescriptionLecture {
  const value: DescriptionLecture = { title: `简介模拟课程 ${n}`, platform: "bilibili", sentences: 40, answers: [], ...setup };
  descriptionState(page).lectures.set(n, value);
  return value;
}

async function openLecture(page: Page, n: number, query = ""): Promise<void> {
  await page.goto(`/contents/${descriptionContentId(n)}${query}`);
  await expect(page.getByTestId("content-title")).toHaveText(`简介模拟课程 ${n}`);
}

/** A promise the mock waits on before answering a fetch, and the function that lets it answer. */
function gate(): { hold: Promise<void>; release: () => void } {
  let release: () => void = () => undefined;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { hold, release };
}

/** The ⋯ menu's 「重新获取简介」, with the menu open. */
async function menuRefetch(page: Page): Promise<Locator> {
  await page.getByTestId("content-menu").click();
  return page.getByTestId("content-menu-refetch-description");
}

/** How the description's text box lays out: whether it clips, and its height in lines. */
function clipping(page: Page): Promise<{ clipped: boolean; lines: number }> {
  return descriptionText(page).evaluate((element) => {
    const lineHeight = Number.parseFloat(getComputedStyle(element).lineHeight);
    return { clipped: element.scrollHeight > element.clientHeight, lines: Math.round(element.clientHeight / lineHeight) };
  });
}

/**
 * The description's left and right edges next to those of the middle column's content box
 * (inside its padding), the title row and the player above it, all in viewport pixels.
 */
function edges(page: Page): Promise<{ description: number[]; content: number[]; title: number[]; player: number[] }> {
  return description(page).evaluate((element) => {
    let scroller: HTMLElement | null = element.parentElement;
    while (scroller !== null && !["auto", "scroll"].includes(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    const inner = scroller?.firstElementChild as HTMLElement;
    const style = getComputedStyle(inner);
    const box = inner.getBoundingClientRect();
    const sides = (node: Element | null | undefined): number[] => {
      const rect = node?.getBoundingClientRect();
      return rect === undefined ? [] : [rect.left, rect.right];
    };
    const player = [...inner.children].find((child) => child.querySelector('[data-testid^="player-"]') !== null);
    return {
      description: sides(element),
      content: [box.left + Number.parseFloat(style.paddingLeft), box.right - Number.parseFloat(style.paddingRight)],
      title: sides(document.querySelector('[data-testid="content-title"]')?.parentElement?.parentElement),
      player: sides(player),
    };
  });
}

/** Asserts the description spans the middle column's content width, edge to edge with the title row and the player. */
async function expectFullWidth(page: Page): Promise<void> {
  const box = await edges(page);
  for (const other of [box.content, box.title, box.player]) {
    expect(other).toHaveLength(2);
    expect(Math.abs((box.description[0] ?? 0) - (other[0] ?? 0))).toBeLessThanOrEqual(1);
    expect(Math.abs((box.description[1] ?? 0) - (other[1] ?? 0))).toBeLessThanOrEqual(1);
  }
}

/** The middle column's scroll container, wherever the layout put it. */
function scroller(page: Page): Locator {
  return page.locator('[data-testid="content-description"]').locator("xpath=ancestor::div[contains(concat(' ', normalize-space(@class), ' '), ' overflow-auto ')][1]");
}

/** Presses a key until `target` has the focus, as a keyboard user would reach it; fails if it never does. */
async function tabTo(page: Page, target: Locator, key: "Tab" | "Shift+Tab" = "Tab", limit = 30): Promise<void> {
  for (let presses = 0; presses < limit; presses += 1) {
    if (await target.evaluate((element) => element === document.activeElement).catch(() => false)) return;
    await page.keyboard.press(key);
  }
  await expect(target).toBeFocused();
}

test.describe("how a description reads", () => {
  test("one sentence that fits shows whole, its link live, and nothing to expand", async ({ page }) => {
    await installMockBackend(page);
    lecture(page, 1, { description: ONE_SENTENCE, checkedAt: 1 });
    await openLecture(page, 1);
    await expect(descriptionText(page)).toHaveText(ONE_SENTENCE);
    await expect(toggle(page)).toHaveCount(0);
    const link = descriptionText(page).getByRole("link");
    await expect(link).toHaveCount(1);
    await expect(link).toHaveAttribute("href", ONE_SENTENCE_URL);
    await expect(link).toHaveAttribute("target", "_blank");
    await expect(link).toHaveAttribute("rel", "noopener noreferrer");
    // Settled: nothing to fetch, nothing to report.
    await expect(fetchButton(page)).toHaveCount(0);
    await expect(status(page)).toHaveCount(0);
  });

  test("22 lines: three lines with an ellipsis and no links until 展开; expanded it opens in place at full length, with no inner scrolling", async ({ page }) => {
    await installMockBackend(page);
    lecture(page, 2, { description: LONG, checkedAt: 1 });
    await openLecture(page, 2);
    expect(await clipping(page)).toEqual({ clipped: true, lines: 3 });
    expect(await descriptionText(page).evaluate((element) => [getComputedStyle(element).webkitLineClamp, getComputedStyle(element).whiteSpace])).toEqual(["3", "pre-wrap"]);
    await expect(descriptionText(page).getByRole("link")).toHaveCount(0);
    await expect(toggle(page)).toHaveText("展开");
    await expect(toggle(page)).toHaveAttribute("aria-expanded", "false");
    const controls = await toggle(page).getAttribute("aria-controls");
    expect(controls).toBe(await descriptionText(page).getAttribute("id"));

    await toggle(page).click();
    await expect(toggle(page)).toHaveText("收起");
    await expect(toggle(page)).toHaveAttribute("aria-expanded", "true");
    await expect(toggle(page)).toHaveAttribute("aria-controls", controls ?? "");
    await expect(descriptionText(page)).toHaveText(LONG);
    const link = descriptionText(page).getByRole("link");
    await expect(link).toHaveCount(1);
    await expect(link).toHaveAttribute("href", LONG_URL);
    await expect(link).toHaveAttribute("rel", "noopener noreferrer");
    // All 22 lines are laid out at full height; nothing inside the description scrolls or takes the focus.
    expect(await clipping(page)).toEqual({ clipped: false, lines: LONG_LINES.length });
    const inner = await description(page).evaluate((element) =>
      [element, ...element.querySelectorAll("*")].map((node) => ({
        overflow: getComputedStyle(node).overflowY,
        scrolls: node.scrollHeight > node.clientHeight + 1 && getComputedStyle(node).overflowY !== "visible",
        maxHeight: getComputedStyle(node).maxHeight,
        tabIndex: node.getAttribute("tabindex"),
      })),
    );
    for (const node of inner) expect(node).toEqual({ overflow: "visible", scrolls: false, maxHeight: "none", tabIndex: null });
    await expect(description(page).getByRole("region")).toHaveCount(0);
    await expectFullWidth(page);

    await toggle(page).click();
    await expect(toggle(page)).toHaveText("展开");
    await expect(descriptionText(page).getByRole("link")).toHaveCount(0);
  });

  test("seven lines with two links: only the http(s) ones become links, once expanded", async ({ page }) => {
    await installMockBackend(page);
    lecture(page, 3, { description: SEVEN, checkedAt: 1 });
    await openLecture(page, 3);
    expect((await clipping(page)).clipped).toBe(true);
    await expect(descriptionText(page).getByRole("link")).toHaveCount(0);
    await toggle(page).click();
    const links = descriptionText(page).getByRole("link");
    await expect(links).toHaveCount(2);
    expect(await links.evaluateAll((elements) => elements.map((element) => element.getAttribute("href")))).toEqual(SEVEN_URLS);
    for (const at of [0, 1]) {
      await expect(links.nth(at)).toHaveAttribute("target", "_blank");
      await expect(links.nth(at)).toHaveAttribute("rel", "noopener noreferrer");
    }
    await expect(descriptionText(page)).toContainText("javascript:alert(1)");
    await expect(descriptionText(page)).toContainText("ftp://files.example.com/a.zip");
  });

  test("no description: nothing at all under the title", async ({ page }) => {
    await installMockBackend(page);
    lecture(page, 4, { checkedAt: 1 });
    await openLecture(page, 4);
    await expect(page.getByTestId("content-title")).toBeVisible();
    await expect(description(page)).toHaveCount(0);
    await expect(status(page)).toHaveCount(0);
    await expect(fetchButton(page)).toHaveCount(0);
  });

  test("a truncated description says so at its end, only when expanded", async ({ page }) => {
    await installMockBackend(page);
    lecture(page, 5, { description: TRUNCATED, truncated: true, checkedAt: 1 });
    await openLecture(page, 5);
    await expect(page.getByTestId("content-description-truncated")).toHaveCount(0);
    await toggle(page).click();
    const note = page.getByTestId("content-description-truncated");
    await expect(note).toHaveText(TRUNCATED_NOTE);
    // At the end of the expanded text, right before 「收起」.
    expect(await note.evaluate((element) => [element.previousElementSibling?.getAttribute("data-testid"), element.nextElementSibling?.getAttribute("data-testid")])).toEqual([
      "content-description-text",
      "content-description-toggle-row",
    ]);
    // The column itself scrolls down to it.
    await scroller(page).evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    await expect(note).toBeInViewport();
    await expect(toggle(page)).toBeInViewport();
  });

  test("it sits under the small print as plain text: text-sm, the muted colour, a 1.7 line height, the column's full width, no box", async ({ page }) => {
    await installMockBackend(page);
    lecture(page, 2, { description: LONG, checkedAt: 1 });
    await openLecture(page, 2);
    const look = await description(page).evaluate((element) => {
      const probe = (className: string): CSSStyleDeclaration => {
        const span = document.createElement("span");
        span.className = className;
        (element.parentElement as HTMLElement).append(span);
        const style = getComputedStyle(span);
        const values = { fontSize: style.fontSize, color: style.color } as CSSStyleDeclaration;
        span.remove();
        return values;
      };
      const style = getComputedStyle(element);
      const text = getComputedStyle(element.querySelector('[data-testid="content-description-text"]') as Element);
      const meta = element.previousElementSibling as HTMLElement;
      return {
        fontSize: style.fontSize,
        textSm: probe("text-sm").fontSize,
        color: style.color,
        muted: probe("text-muted").color,
        lineHeight: Number.parseFloat(style.lineHeight) / Number.parseFloat(style.fontSize),
        textLineHeight: Number.parseFloat(text.lineHeight) / Number.parseFloat(text.fontSize),
        maxWidth: style.maxWidth,
        border: [style.borderTopWidth, style.borderBottomWidth, style.borderLeftWidth, style.borderRightWidth],
        background: style.backgroundColor,
        heading: element.querySelector("h1, h2, h3, h4, h5, h6") !== null,
        gapToMeta: element.getBoundingClientRect().top - meta.getBoundingClientRect().bottom,
        metaText: meta.textContent,
      };
    });
    expect(look.fontSize).toBe(look.textSm);
    expect(look.color).toBe(look.muted);
    expect(look.lineHeight).toBeCloseTo(1.7, 2);
    expect(look.textLineHeight).toBeCloseTo(1.7, 2);
    expect(look.maxWidth).toBe("none");
    expect(look.border).toEqual(["0px", "0px", "0px", "0px"]);
    expect(look.background).toBe("rgba(0, 0, 0, 0)");
    expect(look.heading).toBe(false);
    // The title row's own 4 px gap, and 4 px more of its own.
    expect(look.gapToMeta).toBeCloseTo(8, 0);
    expect(look.metaText).toContain("Bilibili");
    await expectFullWidth(page);
  });
});

test.describe("fetching it", () => {
  test("while a fetch runs both entries are disabled and the line says so; found shows the text and nothing else", async ({ page }) => {
    await installMockBackend(page);
    const wait = gate();
    const state = lecture(page, 10, { answers: [{ result: "found", description: ONE_SENTENCE }], hold: wait.hold });
    await openLecture(page, 10);
    await expect(description(page)).toHaveCount(0);
    await expect(fetchButton(page)).toHaveText("获取简介");
    await fetchButton(page).click();
    await expect(status(page)).toHaveText(FETCHING);
    await expect(status(page)).toHaveAttribute("role", "status");
    await expect(fetchButton(page)).toBeDisabled();
    await expect(await menuRefetch(page)).toHaveAttribute("data-disabled", "");
    await page.keyboard.press("Escape");
    wait.release();
    await expect(descriptionText(page)).toHaveText(ONE_SENTENCE);
    await expect(status(page)).toHaveCount(0);
    // Settled now: the title row no longer offers it.
    await expect(fetchButton(page)).toHaveCount(0);
    expect(descriptionState(page).fetches).toEqual([10]);
    expect(state.checkedAt).toBeDefined();
  });

  test("empty: the line says the platform has none", async ({ page }) => {
    await installMockBackend(page);
    lecture(page, 11, { answers: [{ result: "empty" }] });
    await openLecture(page, 11);
    await fetchButton(page).click();
    await expect(status(page)).toHaveText(EMPTY);
    await expect(description(page)).toHaveCount(0);
    await expect(fetchButton(page)).toHaveCount(0);
  });

  test("unknown: the line offers 重试, which then finds the text", async ({ page }) => {
    await installMockBackend(page);
    lecture(page, 12, { answers: [{ result: "unknown" }, { result: "found", description: SEVEN }] });
    await openLecture(page, 12);
    await fetchButton(page).click();
    await expect(status(page)).toHaveText(`${UNKNOWN} · 重试`);
    await expect(description(page)).toHaveCount(0);
    // Nothing was settled: the title row still offers it.
    await expect(fetchButton(page)).toBeVisible();
    await page.getByTestId("content-description-retry").click();
    await expect(descriptionText(page)).toContainText("示例代码与数据集：");
    await expect(status(page)).toHaveCount(0);
    expect(descriptionState(page).fetches).toEqual([12, 12]);
  });

  test("an error: the line shows its message with 重试, which then finds the text", async ({ page }) => {
    await installMockBackend(page);
    lecture(page, 13, { answers: [SOURCE_UNREACHABLE, { result: "found", description: ONE_SENTENCE }] });
    await openLecture(page, 13);
    await fetchButton(page).click();
    await expect(status(page)).toHaveText(`${UNREACHABLE} · 重试`);
    await expect(fetchButton(page)).toBeEnabled();
    await page.getByTestId("content-description-retry").click();
    await expect(descriptionText(page)).toHaveText(ONE_SENTENCE);
    await expect(status(page)).toHaveCount(0);
  });

  test("superseded: the text another request settled shows, without a message", async ({ page }) => {
    await installMockBackend(page);
    lecture(page, 14, { answers: [{ result: "superseded", description: ONE_SENTENCE }] });
    await openLecture(page, 14);
    await fetchButton(page).click();
    await expect(descriptionText(page)).toHaveText(ONE_SENTENCE);
    await expect(status(page)).toHaveCount(0);
  });

  test("重新获取简介 replaces the text; a failed or unknown refetch keeps it", async ({ page }) => {
    await installMockBackend(page);
    lecture(page, 15, {
      description: "旧的一句简介。",
      checkedAt: 1,
      answers: [{ result: "found", description: ONE_SENTENCE }, SOURCE_UNREACHABLE, { result: "unknown" }],
    });
    await openLecture(page, 15);
    await expect(fetchButton(page)).toHaveCount(0);
    await expect(descriptionText(page)).toHaveText("旧的一句简介。");
    const refetch = await menuRefetch(page);
    await expect(refetch).toHaveText("重新获取简介");
    await refetch.click();
    await expect(descriptionText(page)).toHaveText(ONE_SENTENCE);
    await expect(status(page)).toHaveCount(0);

    await (await menuRefetch(page)).click();
    await expect(status(page)).toHaveText(`${UNREACHABLE} · 重试`);
    await expect(descriptionText(page)).toHaveText(ONE_SENTENCE);

    await (await menuRefetch(page)).click();
    await expect(status(page)).toHaveText(`${UNKNOWN} · 重试`);
    await expect(descriptionText(page)).toHaveText(ONE_SENTENCE);
    expect(descriptionState(page).fetches).toEqual([15, 15, 15]);
  });

  test("a local upload has neither entry", async ({ page }) => {
    await installMockBackend(page);
    await page.goto(`/contents/${LOCAL_CONTENT}`);
    await expect(page.getByTestId("content-title")).toBeVisible();
    await page.getByTestId("content-menu").click();
    await expect(page.getByTestId("content-menu-delete")).toBeVisible();
    await expect(page.getByTestId("content-menu-refetch-description")).toHaveCount(0);
    await expect(fetchButton(page)).toHaveCount(0);
  });
});

test.describe("when 获取简介 is offered", () => {
  /** Waits until the title row has read the lecture's latest Task and that Task's stages. */
  async function openAndSettle(page: Page, n: number, readsTask: boolean): Promise<void> {
    const reads = readsTask ? page.waitForResponse((response) => /\/api\/tasks\/[^/?]+$/.test(new URL(response.url()).pathname)) : Promise.resolve();
    await openLecture(page, n);
    await reads;
    await page.waitForTimeout(300);
  }

  test("hidden while the source stage is running", async ({ page }) => {
    await installMockBackend(page);
    lecture(page, 20, { task: { status: "running", stages: [["source", "running"], ["subtitle", "pending"], ["asr", "pending"]] } });
    await openAndSettle(page, 20, true);
    await expect(fetchButton(page)).toHaveCount(0);
  });

  test("hidden while the source stage is still pending", async ({ page }) => {
    await installMockBackend(page);
    lecture(page, 21, { task: { status: "queued", stages: [["source", "pending"], ["subtitle", "pending"]] } });
    await openAndSettle(page, 21, true);
    await expect(fetchButton(page)).toHaveCount(0);
  });

  test("shown while only the transcription waits for its model", async ({ page }) => {
    await installMockBackend(page);
    lecture(page, 22, { task: { status: "waiting", stages: [["source", "succeeded"], ["subtitle", "succeeded"], ["asr", "waiting_configuration"]] } });
    await openAndSettle(page, 22, true);
    await expect(fetchButton(page)).toBeVisible();
  });
});

test.describe("expanding with the keyboard", () => {
  test("the toggle keeps the focus; the text is no stop of its own, its link is; the wheel over it scrolls the column", async ({ page }) => {
    // Short enough that the middle column scrolls.
    await page.setViewportSize({ width: 1280, height: 560 });
    await installMockBackend(page);
    lecture(page, 2, { description: LONG, checkedAt: 1 });
    await openLecture(page, 2);
    await page.getByTestId("content-rename").focus();
    await tabTo(page, toggle(page));
    await page.keyboard.press("Enter");
    await expect(toggle(page)).toHaveAttribute("aria-expanded", "true");
    await expect(toggle(page)).toBeFocused();
    // Going back from the toggle reaches the link inside the text: nothing in between takes the focus.
    await page.keyboard.press("Shift+Tab");
    await expect(descriptionText(page).getByRole("link")).toBeFocused();

    const columnTop = (): Promise<number> => scroller(page).evaluate((element) => element.scrollTop);
    const before = await columnTop();
    const box = await descriptionText(page).boundingBox();
    if (box === null) throw new Error("no text");
    await page.mouse.move(box.x + box.width / 2, box.y + 10);
    await page.mouse.wheel(0, 200);
    await expect.poll(columnTop).toBeGreaterThan(before);

    await toggle(page).focus();
    await page.keyboard.press("Enter");
    await expect(toggle(page)).toHaveAttribute("aria-expanded", "false");
    await expect(toggle(page)).toBeFocused();
  });
});

test.describe("collapsing from far down", () => {
  /** The middle column's visible area and where 「收起」 and the text are, in viewport pixels. */
  function geometry(page: Page): Promise<{ top: number; bottom: number; toggle: DOMRect; row: DOMRect; text: DOMRect; hit: boolean }> {
    return page.evaluate(() => {
      const button = document.querySelector('[data-testid="content-description-toggle"]') as HTMLElement;
      const row = document.querySelector('[data-testid="content-description-toggle-row"]') as HTMLElement;
      const text = document.querySelector('[data-testid="content-description-text"]') as HTMLElement;
      let scroller: HTMLElement | null = text.parentElement;
      while (scroller !== null && !["auto", "scroll"].includes(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
      const area = (scroller as HTMLElement).getBoundingClientRect();
      const rect = button.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return {
        top: area.top + (scroller as HTMLElement).clientTop,
        bottom: area.top + (scroller as HTMLElement).clientTop + (scroller as HTMLElement).clientHeight,
        toggle: rect.toJSON() as DOMRect,
        row: row.getBoundingClientRect().toJSON() as DOMRect,
        text: text.getBoundingClientRect().toJSON() as DOMRect,
        hit: hit === button || button.contains(hit),
      };
    });
  }

  // Windows display scaling: fractional device pixels must not open a gap under the stuck row or misalign the edges.
  for (const scale of [1, 1.25, 1.5]) {
    test.describe(`at ${scale * 100}% scaling`, () => {
      test.use({ deviceScaleFactor: scale });
      test("expanded, 收起 sticks to the column's bottom while the end is below it, then lands back on the description's start", async ({ page }) => {
        await stickThenCollapse(page);
      });
    });
  }

  async function stickThenCollapse(page: Page): Promise<void> {
    await page.setViewportSize({ width: 1280, height: 560 });
    await installMockBackend(page);
    lecture(page, 6, { description: TRUNCATED, checkedAt: 1 });
    await openLecture(page, 6);
    await toggle(page).click();
    await expect(toggle(page)).toHaveText("收起");
    await expectFullWidth(page);

    // Scroll the column so the middle of the text sits in the middle of its visible area.
    await scroller(page).evaluate((element) => {
      const text = element.querySelector('[data-testid="content-description-text"]') as HTMLElement;
      const area = element.getBoundingClientRect();
      const rect = text.getBoundingClientRect();
      element.scrollTop += rect.top + rect.height / 2 - (area.top + element.clientHeight / 2);
    });
    await expect(toggleRow(page)).toHaveAttribute("data-stuck", "");
    const stuck = await geometry(page);
    // The text runs on below the visible area; 收起 is inside it, on its bottom edge, and on top.
    expect(stuck.text.bottom).toBeGreaterThan(stuck.bottom + 20);
    expect(stuck.text.top).toBeLessThan(stuck.top);
    expect(Math.abs(stuck.row.bottom - stuck.bottom)).toBeLessThanOrEqual(1);
    expect(stuck.toggle.top).toBeGreaterThanOrEqual(stuck.top);
    expect(stuck.toggle.bottom).toBeLessThanOrEqual(stuck.bottom + 0.5);
    expect(stuck.hit).toBe(true);
    await expect(toggle(page)).toBeInViewport();
    // Stuck, its ground is opaque and its divider drawn; the divider sits above the button, not across it.
    const paint = await toggleRow(page).evaluate((element) => [getComputedStyle(element).backgroundColor, getComputedStyle(element).borderTopWidth]);
    expect(paint[0]).not.toBe("rgba(0, 0, 0, 0)");
    expect(paint[1]).toBe("1px");
    expect(stuck.toggle.top).toBeGreaterThan(stuck.row.top + 1);

    // At the end of the text it is back in its natural place, with no divider showing; its ground
    // stays the page's own surface, so nothing shows there either.
    await scroller(page).evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    await expect(toggleRow(page)).not.toHaveAttribute("data-stuck", "");
    const settled = await geometry(page);
    expect(settled.row.bottom).toBeLessThan(settled.bottom - 1);
    expect(settled.row.top).toBeGreaterThanOrEqual(settled.text.bottom - 0.5);
    const natural = await toggleRow(page).evaluate((element) => ({
      ground: getComputedStyle(element).backgroundColor,
      page: getComputedStyle(document.body).backgroundColor,
      divider: getComputedStyle(element).borderTopColor,
    }));
    expect(natural.ground).toBe(natural.page);
    expect(natural.divider).toBe("rgba(0, 0, 0, 0)");

    // Back to the middle, then collapse from the stuck position: the start comes back into view.
    await scroller(page).evaluate((element) => {
      const text = element.querySelector('[data-testid="content-description-text"]') as HTMLElement;
      const area = element.getBoundingClientRect();
      const rect = text.getBoundingClientRect();
      element.scrollTop += rect.top + rect.height / 2 - (area.top + element.clientHeight / 2);
    });
    await expect(toggleRow(page)).toHaveAttribute("data-stuck", "");
    await expect(description(page)).not.toBeInViewport({ ratio: 1 });
    await toggle(page).click();
    await expect(toggle(page)).toHaveText("展开");
    await expect(toggle(page)).toBeFocused();
    await expect(descriptionText(page)).toBeInViewport({ ratio: 1 });
    const back = await geometry(page);
    expect(back.text.top).toBeGreaterThanOrEqual(back.top - 0.5);
    await expect(toggleRow(page)).not.toHaveAttribute("data-stuck", "");
  }

  test("collapsing with the start in view leaves the column where it is", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await installMockBackend(page);
    lecture(page, 2, { description: LONG, checkedAt: 1 });
    await openLecture(page, 2);
    await toggle(page).click();
    const before = await scroller(page).evaluate((element) => element.scrollTop);
    await toggle(page).click();
    await expect(toggle(page)).toHaveText("展开");
    expect(await scroller(page).evaluate((element) => element.scrollTop)).toBe(before);
  });

  for (const theme of THEMES) {
    test(`stuck, its ground is the column's own background and its divider the line colour, in the ${theme} theme`, async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 560 });
      await installMockBackend(page);
      lecture(page, 6, { description: TRUNCATED, checkedAt: 1 });
      await setTheme(page, theme);
      await openLecture(page, 6);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await toggle(page).click();
      await scroller(page).evaluate((element) => {
        const text = element.querySelector('[data-testid="content-description-text"]') as HTMLElement;
        element.scrollTop += text.getBoundingClientRect().top - element.getBoundingClientRect().top + 40;
      });
      await expect(toggleRow(page)).toHaveAttribute("data-stuck", "");
      const colours = await toggleRow(page).evaluate((element) => {
        // What is actually painted behind the description: the first opaque background up the tree.
        let backdrop = "rgba(0, 0, 0, 0)";
        for (let node = element.parentElement; node !== null; node = node.parentElement) {
          const colour = getComputedStyle(node).backgroundColor;
          if (colour !== "rgba(0, 0, 0, 0)" && colour !== "transparent") {
            backdrop = colour;
            break;
          }
        }
        const probe = document.createElement("span");
        probe.style.color = "var(--color-line)";
        element.append(probe);
        const line = getComputedStyle(probe).color;
        probe.remove();
        const style = getComputedStyle(element);
        return { ground: style.backgroundColor, backdrop, divider: style.borderTopColor, line };
      });
      expect(colours.backdrop).not.toBe("rgba(0, 0, 0, 0)");
      expect(colours.ground).toBe(colours.backdrop);
      expect(colours.divider).toBe(colours.line);
    });
  }
});

test.describe("width", () => {
  /** One paragraph without a break: two lines in a wide column, four in the narrowest. */
  const ONE_LONG_LINE = "这是一段没有换行的简介，用来检查宽度变化时是否需要展开按钮：在宽栏里它只占两行，不需要展开；把中间一栏收窄以后，同一段文字会折成四行以上，这时才应当出现展开按钮。";
  const THREE_SHORT = "第一行。\n第二行。\n第三行。";
  const FOUR_SHORT = "第一行。\n第二行。\n第三行。\n第四行。";

  /** Narrows the middle column by giving the output column the rest of the window. */
  async function middleWidth(page: Page, outputs: number): Promise<number> {
    await page.evaluate(([key, value]) => localStorage.setItem(key, value), [OUTPUTS_WIDTH_KEY, String(outputs)] as const);
    await page.reload();
    await expect(page.getByTestId("content-title")).toBeVisible();
    // The title row spans the middle column.
    return page.getByTestId("content-title").evaluate((element) => element.parentElement?.parentElement?.getBoundingClientRect().width ?? 0);
  }

  test("one long line needs 展开 only in a narrow column; three short lines never do, four always", async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 900 });
    await installMockBackend(page);
    lecture(page, 30, { description: ONE_LONG_LINE, checkedAt: 1 });
    lecture(page, 31, { description: THREE_SHORT, checkedAt: 1 });
    lecture(page, 32, { description: FOUR_SHORT, checkedAt: 1 });
    await openLecture(page, 30);
    const wide = await middleWidth(page, 400);
    await expect(toggle(page)).toHaveCount(0);
    expect(await clipping(page)).toEqual({ clipped: false, lines: 2 });
    await expectFullWidth(page);
    const narrow = await middleWidth(page, 1600);
    expect(narrow).toBeLessThan(wide);
    await expect(toggle(page)).toHaveText("展开");
    expect(await clipping(page)).toEqual({ clipped: true, lines: 3 });
    await expectFullWidth(page);
    // The column widening and narrowing again re-measures in place, without a reload.
    await page.setViewportSize({ width: 2400, height: 900 });
    await expect(toggle(page)).toHaveCount(0);
    expect((await clipping(page)).clipped).toBe(false);
    await expectFullWidth(page);
    await page.setViewportSize({ width: 1600, height: 900 });
    await expect(toggle(page)).toHaveText("展开");
    await expectFullWidth(page);

    for (const [n, toggled] of [
      [31, false],
      [32, true],
    ] as const) {
      await openLecture(page, n);
      for (const outputs of [400, 1600]) {
        await middleWidth(page, outputs);
        await expect(toggle(page)).toHaveCount(toggled ? 1 : 0);
      }
    }
  });

  test("it follows the column as it is dragged, swapped, widened by folding the sidebar and laid out as a single column, without a reload", async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 900 });
    await installMockBackend(page);
    lecture(page, 30, { description: ONE_LONG_LINE, checkedAt: 1 });
    await openLecture(page, 30);
    await middleWidth(page, 400);
    await expect(toggle(page)).toHaveCount(0);
    const descriptionWidth = (): Promise<number> => description(page).evaluate((element) => element.getBoundingClientRect().width);
    const start = await descriptionWidth();

    // Dragging the splitter toward the middle column narrows it until the line needs 展开.
    const splitter = await page.getByTestId("content-splitter").boundingBox();
    if (splitter === null) throw new Error("no splitter");
    const x = splitter.x + splitter.width / 2;
    const y = splitter.y + splitter.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - 400, y, { steps: 8 });
    await page.mouse.move(x - 800, y, { steps: 8 });
    await page.mouse.up();
    await expect.poll(descriptionWidth).toBeLessThan(start - 300);
    await expect(toggle(page)).toHaveText("展开");
    await expectFullWidth(page);
    // And back: wide enough again, 展开 goes away.
    const back = await page.getByTestId("content-splitter").boundingBox();
    if (back === null) throw new Error("no splitter");
    await page.mouse.move(back.x + back.width / 2, y);
    await page.mouse.down();
    await page.mouse.move(back.x + back.width / 2 + 800, y, { steps: 16 });
    await page.mouse.up();
    await expect(toggle(page)).toHaveCount(0);
    await expectFullWidth(page);

    // Swapped columns: still the full middle width.
    await page.evaluate((key) => localStorage.setItem(key, "1"), SWAPPED_KEY);
    await page.reload();
    await expect(page.getByTestId("content-title")).toBeVisible();
    await expectFullWidth(page);
    await page.evaluate((key) => localStorage.removeItem(key), SWAPPED_KEY);
    await page.reload();
    await expect(page.getByTestId("content-title")).toBeVisible();

    // Folding the sidebar widens the column in place.
    const beforeFold = await descriptionWidth();
    await page.getByTestId("sidebar").getByRole("button", { name: "折叠侧栏" }).click();
    await expect.poll(descriptionWidth).toBeGreaterThan(beforeFold + 50);
    await expectFullWidth(page);

    // A window too narrow for columns: the single layout, the line clipped again.
    await page.setViewportSize({ width: BREAKPOINT_SINGLE_PX - 360, height: 900 });
    await expect(page.locator('[data-layout="single"]')).toBeVisible();
    await expect(toggle(page)).toHaveText("展开");
    await expectFullWidth(page);
  });
});

test.describe("what a fetch leaves alone", () => {
  test("playback goes on, the chat draft stays and the reader keeps its place", async ({ page }) => {
    await installMockBackend(page, { mode: "server" });
    lecture(page, 40, { cached: true, sentences: 120, answers: [{ result: "found", description: LONG }] });
    await openLecture(page, 40, "?tab=transcript");
    // Arriving from a list loop plays the cached copy in the local player.
    await page.evaluate(() => history.replaceState({ ...(history.state as object), usr: { autoplayLocal: true } }, ""));
    await page.reload();
    const video = page.getByTestId("player-local").locator("video");
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.readyState)).toBeGreaterThanOrEqual(2);
    await video.evaluate(async (element: HTMLVideoElement) => {
      element.muted = true;
      await element.play();
    });
    const chat = page.getByTestId("chat-panel").getByTestId("chat-input");
    await chat.fill("这节课的第二部分讲了什么？");
    const reader = page.getByTestId("transcript-reader");
    await expect(reader.locator("[data-segment-id]").first()).toBeVisible();
    await reader.evaluate((element) => {
      element.scrollTop = 600;
    });
    await page.waitForTimeout(300);
    const readerTop = await reader.evaluate((element) => element.scrollTop);
    expect(readerTop).toBeGreaterThan(100);
    const time = (): Promise<number> => video.evaluate((element: HTMLVideoElement) => element.currentTime);
    const before = await time();

    await fetchButton(page).click();
    await expect(descriptionText(page)).toContainText("【课程简介】");
    await page.waitForTimeout(800);
    expect(await time()).toBeGreaterThan(before + 0.5);
    expect(await video.evaluate((element: HTMLVideoElement) => element.paused)).toBe(false);
    await expect(chat).toHaveValue("这节课的第二部分讲了什么？");
    expect(Math.abs((await reader.evaluate((element) => element.scrollTop)) - readerTop)).toBeLessThanOrEqual(1);
  });
});
