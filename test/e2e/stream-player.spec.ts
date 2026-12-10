import { expect, test, type Page } from "@playwright/test";
import { CLIP_SERVER_PORT } from "../fixtures/e2e/global-setup.ts";
import { BILI_REVISION, BILIBILI_CONTENT, installMockBackend } from "./mock-backend.ts";

// The mock backend's Bilibili lecture, served as a Douyin video: Douyin has no embeddable
// player, so it plays online through the relay. The relay is the clip server (range-capable).
const CONTENT = BILIBILI_CONTENT;
const CLIP_URL = `http://127.0.0.1:${CLIP_SERVER_PORT}/local-player.webm`;

interface Relay {
  /** `POST …/stream-session` requests so far. */
  sessions(): number;
}

/**
 * Turns the lecture into a relayed Douyin video and answers its play sessions; `failFirstStream`
 * makes the first session's file fail, as a lapsed session would. Call after `installMockBackend`.
 */
async function relayed(page: Page, options: { failFirstStream?: boolean } = {}): Promise<Relay> {
  let sessions = 0;
  let failed = false;
  await page.route(`**/api/contents/${CONTENT}`, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    // Answered here rather than by fetching the mock's answer: `route.fetch` would bypass the
    // mock backend and reach the real web server.
    await route.fulfill({
      json: {
        id: CONTENT,
        source: { kind: "douyin", platformContentId: "7300000000000000001", sourceUrl: "https://www.douyin.com/video/7300000000000000001" },
        title: "第二讲：抖音模拟视频",
        durationMs: 120_000,
        rawLanguage: "zh-CN",
        primaryTranscriptRevisionId: BILI_REVISION,
        processingStatus: "succeeded",
        collections: [],
        createdAt: 1_790_000_000_000,
        updatedAt: 1_790_000_000_000,
        media: [],
      },
    });
  });
  await page.route(`**/api/contents/${CONTENT}/stream-session`, async (route) => {
    sessions += 1;
    const playId = `01J00000000000000000PLAY${String(sessions).padStart(2, "0")}`;
    await route.fulfill({ json: { url: `/api/contents/${CONTENT}/stream?play=${playId}`, playId, height: 720, totalBytes: 1_000_000 } });
  });
  await page.route((url) => url.pathname === `/api/contents/${CONTENT}/stream`, async (route) => {
    if (options.failFirstStream === true && !failed && route.request().url().includes("PLAY01")) {
      failed = true;
      await route.fulfill({ status: 410, body: "" });
      return;
    }
    await route.continue({ url: CLIP_URL });
  });
  return { sessions: () => sessions };
}

test.describe("relayed online stream", () => {
  test("shows the cover until the user plays, then connects once and plays in the local player", async ({ page }) => {
    await installMockBackend(page, { mode: "server" });
    const relay = await relayed(page);
    await page.goto(`/contents/${CONTENT}`);
    const idle = page.getByTestId("player-stream-idle");
    await expect(idle).toBeVisible();
    await expect(page.getByTestId("switch-player-online")).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("summary-body")).toBeVisible();
    expect(relay.sessions()).toBe(0);

    // Keyboard reaches the button and starts it; focus moves on to the player.
    await idle.focus();
    await page.keyboard.press("Enter");
    const video = page.getByTestId("player-local").locator("video");
    await expect(video).toHaveAttribute("src", /\/stream\?play=/);
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.readyState)).toBeGreaterThanOrEqual(2);
    await expect(page.getByTestId("player-stream")).toHaveAttribute("data-state", "playing");
    await expect(page.getByTestId("player-local")).toBeFocused();
    expect(relay.sessions()).toBe(1);
  });

  test("opens a new session by itself when the file fails, and plays on", async ({ page }) => {
    await installMockBackend(page, { mode: "server" });
    const relay = await relayed(page, { failFirstStream: true });
    await page.goto(`/contents/${CONTENT}`);
    await page.getByTestId("player-stream-idle").click();
    const video = page.getByTestId("player-local").locator("video");
    await expect(video).toHaveAttribute("src", /play=01J00000000000000000PLAY02/);
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.readyState)).toBeGreaterThanOrEqual(2);
    await expect(page.getByTestId("player-stream-failed")).toHaveCount(0);
    expect(relay.sessions()).toBe(2);
  });
});
