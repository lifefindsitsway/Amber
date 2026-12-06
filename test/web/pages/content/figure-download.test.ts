import i18next from "i18next";
import { afterEach, describe, expect, it } from "vitest";
import { figureDtoSchema, type FigureDto } from "../../../../src/shared/dto/figure.ts";
import { ApiError } from "../../../../src/web/api/client.ts";
import { initI18n } from "../../../../src/web/i18n.ts";
import {
  FIGURE_DOWNLOAD_FORMAT_KEY,
  figureDownloadErrorText,
  figureDownloadName,
  figuresInReadingOrder,
  rememberDownloadFormat,
  rememberedDownloadFormat,
} from "../../../../src/web/pages/content/figure-download.ts";

function figure(id: string, placement: { displayMs?: number; sortKey?: number } = {}, overrides: Partial<FigureDto> = {}): FigureDto {
  return figureDtoSchema.parse({
    id,
    contentId: "c1",
    source: "upload",
    placement: { displayMs: placement.displayMs ?? 0, anchor: null, sortKey: placement.sortKey ?? 0 },
    widthRatio: 0.7,
    image: { width: 4, height: 3, bytes: 10, sha256: "0".repeat(64) },
    version: 1,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  });
}

afterEach(() => localStorage.clear());

describe("figuresInReadingOrder", () => {
  const items = [figure("late", { displayMs: 9_000 }), figure("early", { displayMs: 1_000 }), figure("mid", { displayMs: 5_000 }), figure("waiting", { displayMs: 2_000 })];

  it("follows the reading's places in the whole text, then the figures without a place by time", () => {
    // The reading placed `late` before `early` (anchored there), whatever their times; `waiting` has no place yet.
    expect(figuresInReadingOrder(items, ["mid", "late", "early"]).map((item) => item.id)).toEqual(["mid", "late", "early", "waiting"]);
  });

  it("is the same whatever a filter hides on screen, since the places are those of the whole text", () => {
    const placed = ["early", "mid", "late"];
    expect(figuresInReadingOrder(items, placed).map((item) => item.id)).toEqual(["early", "mid", "late", "waiting"]);
  });

  it("ignores places of figures no longer live and places named twice", () => {
    expect(figuresInReadingOrder(items, ["gone", "mid", "mid"]).map((item) => item.id)).toEqual(["mid", "early", "waiting", "late"]);
  });

  it("without a reading view orders by time, then sort key, then age, then id", () => {
    const tied = [
      figure("b", { displayMs: 1_000, sortKey: 1 }, { createdAt: 5 }),
      figure("c", { displayMs: 1_000, sortKey: 1 }, { createdAt: 5 }),
      figure("a", { displayMs: 1_000, sortKey: 1 }, { createdAt: 9 }),
      figure("z", { displayMs: 1_000, sortKey: 0 }, { createdAt: 99 }),
      figure("first", { displayMs: 0, sortKey: 7 }),
    ];
    expect(figuresInReadingOrder(tied, undefined).map((item) => item.id)).toEqual(["first", "z", "b", "c", "a"]);
  });
});

describe("figureDownloadName", () => {
  it("names a frame by its capture time, else by the first line of its caption, else 「图片」", () => {
    const t = initI18n().t.bind(i18next);
    expect(figureDownloadName({ capturedAtMs: 65_000, caption: "说明" }, t)).toBe("截图 1:05");
    expect(figureDownloadName({ caption: "\n  第一行 \n第二行" }, t)).toBe("第一行");
    expect(figureDownloadName({ caption: " \n " }, t)).toBe("图片");
    expect(figureDownloadName({}, t)).toBe("图片");
  });
});

describe("remembered download format", () => {
  it("is PNG until another is chosen, and ignores anything stored that is not a format", () => {
    expect(rememberedDownloadFormat()).toBe("png");
    rememberDownloadFormat("jpeg");
    expect(localStorage.getItem(FIGURE_DOWNLOAD_FORMAT_KEY)).toBe("jpeg");
    expect(rememberedDownloadFormat()).toBe("jpeg");
    localStorage.setItem(FIGURE_DOWNLOAD_FORMAT_KEY, "webp");
    expect(rememberedDownloadFormat()).toBe("png");
  });
});

describe("figureDownloadErrorText", () => {
  it("says the server's words, ours when it has none, and the size limit for a reply that grew too large", () => {
    const t = initI18n().t.bind(i18next);
    const tooLarge = new ApiError(400, { class: "invalid_request", code: "invalid_request.figure_download_too_large", retryDisposition: "never", userMessage: "所选图片转换后超过 1.0 GB，请分批下载", details: { limit: 1 } });
    expect(figureDownloadErrorText(tooLarge, t)).toBe(tooLarge.error.userMessage);
    const local = new ApiError(200, { class: "internal", code: "internal", retryDisposition: "never", userMessage: "", upstreamMessage: "response too large" });
    expect(figureDownloadErrorText(local, t)).toBe("所选图片转换后超过 1.0 GB，请分批下载");
    expect(figureDownloadErrorText(new Error("x"), t)).toBe("下载失败，请重试");
  });
});
