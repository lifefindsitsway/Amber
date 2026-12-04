import { expect, test, type Locator, type Page } from "@playwright/test";
import { E2E_ADMIN, E2E_SERVER_PORT } from "./constants.ts";
import { seedContent, userIdOf } from "./seed.ts";

/*
 * Joining sentences and removing an empty line against the real backend: the draft autosaves,
 * opens again as it was saved, commits as a manual revision whose times, sources, paragraphs
 * and speakers follow the edit, and exports as subtitles from it.
 */

test.describe.configure({ mode: "serial" });

const ORIGIN = `http://127.0.0.1:${E2E_SERVER_PORT}`;
const CSRF = { "x-amber-request": "1", origin: ORIGIN };

/**
 * Logs the preset administrator in, whether or not an earlier spec of this backend already
 * replaced the preset password.
 */
async function logIn(page: Page): Promise<void> {
  const changed = (await page.request.post("/api/auth/login", { headers: CSRF, data: { username: E2E_ADMIN.username, password: E2E_ADMIN.password } })).status() === 200;
  await page.context().clearCookies();
  await page.goto("/login");
  const form = page.getByTestId("login-form");
  await form.getByLabel("用户名").fill(E2E_ADMIN.username);
  await form.getByLabel("密码", { exact: true }).fill(changed ? E2E_ADMIN.password : E2E_ADMIN.initialPassword);
  await form.getByRole("button", { name: "登录" }).click();
  if (!changed) {
    const change = page.getByTestId("change-password-form");
    await change.getByLabel("新密码", { exact: true }).fill(E2E_ADMIN.password);
    await change.getByLabel("确认新密码").fill(E2E_ADMIN.password);
    await change.getByRole("button", { name: "保存新密码" }).click();
  }
  await expect(page.getByTestId("account-card")).toHaveText(E2E_ADMIN.username);
}

/** Six cues: the teacher four times, then the student twice, 2 s apart, each 1.5 s long. */
const LECTURE = ["张老师：大家好", "张老师：今天讲字幕", "张老师：字幕很重要", "张老师：先看时间轴", "李同学：老师好", "李同学：我有个问题"]
  .map((line, index) => `${index + 1}\n00:00:${String(index * 2).padStart(2, "0")},000 --> 00:00:${String(index * 2 + 1).padStart(2, "0")},500\n${line}\n`)
  .join("\n");

interface Segment {
  id: string;
  startMs: number;
  endMs: number;
  text: string;
  speakerId?: string;
  paragraphStart?: boolean;
  looseJoin?: boolean;
  sourceSegmentIds: string[];
}

/** A GET from the page, which holds the session cookie. */
const get = <T,>(page: Page, url: string): Promise<T> => page.evaluate(async (path) => (await fetch(path)).json() as Promise<T>, url);

const rows = (page: Page): Locator => page.getByTestId("sentence-rows");
const row = (page: Page, index: number): Locator => rows(page).locator(`:scope > [data-sentence-index="${index}"]`);
const area = (page: Page, index: number): Locator => row(page, index).locator("textarea");

async function openEditor(page: Page, contentId: string): Promise<void> {
  await page.goto(`/contents/${contentId}?tab=transcript`);
  await expect(page.getByTestId("transcript-reader").locator("[data-segment-id]").first()).toBeVisible();
  await page.getByTestId("transcript-edit").click();
  await expect(rows(page)).toHaveAttribute("data-initial-scroll", /.+/);
}

async function caret(page: Page, index: number, at: number): Promise<void> {
  await area(page, index).focus();
  await area(page, index).evaluate((element, offset) => (element as unknown as { setSelectionRange(start: number, end: number): void }).setSelectionRange(offset, offset), at);
}

test("joined sentences and a removed empty line autosave, reopen, commit and export with the right times, sources, paragraphs and speakers", async ({ page }) => {
  await logIn(page);
  const contentId = seedContent(userIdOf(E2E_ADMIN.username), "并句与删空行");
  const imported = await page.evaluate(
    async ({ id, text }) => {
      const headers = { "content-type": "application/json", "x-amber-request": "1" };
      const preview = (await (await fetch("/api/subtitles/inspect", { method: "POST", headers, body: JSON.stringify({ text, filename: "lecture.srt", contentId: id }) })).json()) as {
        digest: string;
        speakers: { candidates: Array<{ key: string; preselected: boolean }> };
      };
      const response = await fetch(`/api/contents/${id}/subtitle-import`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          text,
          filename: "lecture.srt",
          format: "srt",
          language: "zh-CN",
          options: { expectedDigest: preview.digest, speakers: { prefixNames: preview.speakers.candidates.filter((candidate) => candidate.preselected).map((candidate) => candidate.key), unlabeled: "inherit" } },
        }),
      });
      return response.status;
    },
    { id: contentId, text: LECTURE },
  );
  expect(imported).toBe(201);
  const listed = await get<{ primaryTranscriptRevisionId: string }>(page, `/api/contents/${contentId}/transcript/revisions`);
  const baseId = listed.primaryTranscriptRevisionId;
  const base = (await get<{ items: Segment[] }>(page, `/api/transcript/revisions/${baseId}/segments`)).items;
  expect(base.map((segment) => segment.text)).toEqual(["大家好", "今天讲字幕", "字幕很重要", "先看时间轴", "老师好", "我有个问题"]);
  const [teacher, student] = [base[0]?.speakerId, base[4]?.speakerId];
  expect(teacher).toBeDefined();
  expect(student).toBeDefined();
  expect(base.some((segment) => segment.paragraphStart !== undefined)).toBe(false);
  const ids = base.map((segment) => segment.id);

  await openEditor(page, contentId);
  await expect(rows(page).locator(":scope > [data-sentence-index]")).toHaveCount(6);
  // A paragraph at 字幕很重要 gives the draft explicit paragraphs: 1 | 3 | 5 (the student).
  await caret(page, 2, 0);
  await page.keyboard.press("Control+Enter");
  // 字幕很重要 (a paragraph start) joins 今天讲字幕: the start goes on to 先看时间轴. The
  // transcript was never proofread, so the text joins with a space.
  await caret(page, 2, 0);
  await page.keyboard.press("Backspace");
  await expect(area(page, 1)).toHaveValue("今天讲字幕 字幕很重要");
  // 先看时间轴 is emptied with the keyboard and removed as an empty line.
  await area(page, 2).focus();
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Backspace");
  await expect(area(page, 2)).toHaveValue("");
  await row(page, 2).getByTestId("empty-line-remove").click();
  await expect(rows(page).locator(":scope > [data-sentence-index]")).toHaveCount(4);
  await expect(page.getByTestId("draft-save-status")).toHaveText("自动保存", { timeout: 10_000 });

  const draft = await get<{ baseRevisionId: string; segments: Segment[] }>(page, `/api/contents/${contentId}/transcript/draft`);
  expect(draft.baseRevisionId).toBe(baseId);
  expect(draft.segments.map(({ startMs, endMs, text, sourceSegmentIds, paragraphStart, speakerId }) => ({ startMs, endMs, text, sourceSegmentIds, paragraphStart, speakerId }))).toEqual([
    { startMs: 0, endMs: 1_500, text: "大家好", sourceSegmentIds: [ids[0]], paragraphStart: true, speakerId: teacher },
    { startMs: 2_000, endMs: 5_500, text: "今天讲字幕 字幕很重要", sourceSegmentIds: [ids[1], ids[2]], paragraphStart: false, speakerId: teacher },
    { startMs: 8_000, endMs: 9_500, text: "老师好", sourceSegmentIds: [ids[4]], paragraphStart: true, speakerId: student },
    { startMs: 10_000, endMs: 11_500, text: "我有个问题", sourceSegmentIds: [ids[5]], paragraphStart: false, speakerId: student },
  ]);

  // Leaving and coming back opens the saved draft as it was.
  await page.getByTestId("draft-exit").click();
  await openEditor(page, contentId);
  await expect.poll(() => rows(page).locator(":scope > [data-sentence-index] textarea").evaluateAll((areas) => areas.map((item) => (item as unknown as { value: string }).value))).toEqual([
    "大家好",
    "今天讲字幕 字幕很重要",
    "老师好",
    "我有个问题",
  ]);

  await page.getByTestId("draft-commit").click();
  await expect(rows(page)).toHaveCount(0);
  const after = await get<{ primaryTranscriptRevisionId: string; revisions: Array<{ id: string; kind: string; parentRevisionId?: string; looseJoin?: boolean }> }>(page, `/api/contents/${contentId}/transcript/revisions`);
  const committed = after.revisions.find((item) => item.id === after.primaryTranscriptRevisionId);
  expect(committed).toMatchObject({ kind: "manual", parentRevisionId: baseId, looseJoin: true });
  const segments = (await get<{ items: Segment[] }>(page, `/api/transcript/revisions/${after.primaryTranscriptRevisionId}/segments`)).items;
  expect(segments.map(({ startMs, endMs, text, sourceSegmentIds, paragraphStart, speakerId }) => ({ startMs, endMs, text, sourceSegmentIds, paragraphStart, speakerId }))).toEqual([
    { startMs: 0, endMs: 1_500, text: "大家好", sourceSegmentIds: [ids[0]], paragraphStart: true, speakerId: teacher },
    { startMs: 2_000, endMs: 5_500, text: "今天讲字幕 字幕很重要", sourceSegmentIds: [ids[1], ids[2]], paragraphStart: false, speakerId: teacher },
    { startMs: 8_000, endMs: 9_500, text: "老师好", sourceSegmentIds: [ids[4]], paragraphStart: true, speakerId: student },
    { startMs: 10_000, endMs: 11_500, text: "我有个问题", sourceSegmentIds: [ids[5]], paragraphStart: false, speakerId: student },
  ]);

  const srt = await page.evaluate(
    async ({ id, revisionId }) => {
      const response = await fetch(`/api/contents/${id}/export`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-amber-request": "1" },
        body: JSON.stringify({ format: "srt", revisionId, includeSpeakers: true, speakerLabels: "every" }),
      });
      return { status: response.status, text: await response.text() };
    },
    { id: contentId, revisionId: after.primaryTranscriptRevisionId },
  );
  expect(srt.status).toBe(200);
  const cues = srt.text.replace(/^﻿/u, "").trim().split(/\r?\n\r?\n/u);
  expect(cues).toHaveLength(4);
  expect(cues[1]).toMatch(/^2\r?\n00:00:02,000 --> 00:00:05,500\r?\n.*张老师.*今天讲字幕 字幕很重要$/su);
  expect(cues[2]).toMatch(/^3\r?\n00:00:08,000 --> 00:00:09,500\r?\n.*李同学.*老师好$/su);
});
