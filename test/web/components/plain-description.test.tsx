import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlainDescription } from "../../../src/web/components/plain-description.tsx";

/** jsdom lays nothing out: heights come from this fake, keyed on the classes that clip. */
const CLAMP_PX = 60;
let contentPx = 20;
let resize: (() => void) | undefined;
/** jsdom has no `scrollIntoView`; each test that needs one installs a mock, removed afterwards. */
const originalScrollIntoView = Element.prototype.scrollIntoView;

function mockScrollIntoView(): ReturnType<typeof vi.fn> {
  const mock = vi.fn();
  Element.prototype.scrollIntoView = mock;
  return mock;
}

afterEach(() => {
  Element.prototype.scrollIntoView = originalScrollIntoView;
});

beforeEach(() => {
  contentPx = 20;
  resize = undefined;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    },
  );
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(() => contentPx);
  vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(function (this: Element) {
    if (this.classList.contains("line-clamp-3")) return Math.min(contentPx, CLAMP_PX);
    return contentPx;
  });
});

const LONG = "第一段介绍\n第二段 https://example.com/a，还有 http://b.example.com/x\n\n第三段\n第四段\n第五段";

function renderDescription(text: string, options: { truncated?: boolean; px?: number } = {}) {
  contentPx = options.px ?? contentPx;
  return render(<PlainDescription text={text} truncated={options.truncated ?? false} maxChars={10000} />);
}

describe("PlainDescription", () => {
  it("renders nothing for empty text", () => {
    const { container } = renderDescription("");
    expect(container.innerHTML).toBe("");
  });

  it("shows short text without a toggle and with its links", () => {
    renderDescription("简介 https://example.com/a。", { px: 20 });
    expect(screen.queryByTestId("content-description-toggle")).toBeNull();
    const link = screen.getByRole("link", { name: "https://example.com/a" });
    expect(link.getAttribute("href")).toBe("https://example.com/a");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("collapses long text behind 「展开」 with no links in the DOM", () => {
    const { container } = renderDescription(LONG, { px: 200 });
    const toggle = screen.getByTestId("content-description-toggle");
    expect(toggle.textContent).toBe("展开");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector("a")).toBeNull();
    expect(screen.getByTestId("content-description-text").className).toContain("line-clamp-3");
    expect(screen.getByTestId("content-description-text").textContent).toBe(LONG);
    expect(screen.queryByRole("region")).toBeNull();
  });

  it("expands inline, with links and 「收起」, into no inner scrolling box, then collapses back", () => {
    const { container } = renderDescription(LONG, { px: 200 });
    fireEvent.click(screen.getByTestId("content-description-toggle"));
    const toggle = screen.getByTestId("content-description-toggle");
    expect(toggle.textContent).toBe("收起");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const hrefs = [...container.querySelectorAll("a")].map((link) => link.getAttribute("href"));
    expect(hrefs).toEqual(["https://example.com/a", "http://b.example.com/x"]);
    const text = screen.getByTestId("content-description-text");
    expect(text.className).not.toContain("line-clamp-3");
    // The column scrolls the expanded text: nothing inside is a region, focusable or capped.
    expect(screen.queryByRole("region")).toBeNull();
    const wrapper = screen.getByTestId("content-description");
    for (const element of [wrapper, ...wrapper.querySelectorAll("*")]) {
      expect(element.hasAttribute("tabindex")).toBe(false);
      expect(element.className.toString()).not.toMatch(/overflow-y-auto|overflow-auto|max-h-/);
    }
    // 「收起」 follows the text, in a row that sticks to the bottom of the column.
    const row = screen.getByTestId("content-description-toggle-row");
    expect(row.contains(toggle)).toBe(true);
    expect(row.className).toContain("sticky");
    expect(row.className).toContain("bottom-0");
    expect(text.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(toggle);
    expect(screen.getByTestId("content-description-toggle").textContent).toBe("展开");
    expect(container.querySelector("a")).toBeNull();
    expect(screen.getByTestId("content-description-toggle-row").className).not.toContain("sticky");
  });

  it("points the toggle at the text it controls", () => {
    renderDescription(LONG, { px: 200 });
    const toggle = screen.getByTestId("content-description-toggle");
    const id = toggle.getAttribute("aria-controls");
    expect(id).toBeTruthy();
    expect(document.getElementById(id ?? "")).toBe(screen.getByTestId("content-description-text"));
    fireEvent.click(toggle);
    expect(screen.getByTestId("content-description-toggle").getAttribute("aria-controls")).toBe(id);
  });

  it("collapsing scrolls the start back into view when it is above the column, and keeps the focus on the toggle", () => {
    const scrollIntoView = mockScrollIntoView();
    renderDescription(LONG, { px: 200 });
    const wrapper = screen.getByTestId("content-description");
    const toggle = screen.getByTestId("content-description-toggle");
    fireEvent.click(toggle);
    toggle.focus();
    // Scrolled far down: the description starts above the visible area.
    vi.spyOn(wrapper, "getBoundingClientRect").mockReturnValue({ top: -300, bottom: 40, left: 0, right: 0, width: 0, height: 340, x: 0, y: -300, toJSON: () => ({}) });
    fireEvent.click(toggle);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView.mock.contexts[0]).toBe(wrapper);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest", behavior: "instant" });
    expect(screen.getByTestId("content-description-toggle").textContent).toBe("展开");
    expect(document.activeElement).toBe(screen.getByTestId("content-description-toggle"));
  });

  it("collapsing leaves the scroll alone when the start is already in view", () => {
    const scrollIntoView = mockScrollIntoView();
    renderDescription(LONG, { px: 200 });
    fireEvent.click(screen.getByTestId("content-description-toggle"));
    fireEvent.click(screen.getByTestId("content-description-toggle"));
    expect(scrollIntoView).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByTestId("content-description-toggle"));
  });

  it("is not a region or focusable when the expanded text is short either", () => {
    renderDescription(LONG, { px: 100 });
    fireEvent.click(screen.getByTestId("content-description-toggle"));
    expect(screen.queryByRole("region")).toBeNull();
    expect(screen.getByTestId("content-description-text").hasAttribute("tabindex")).toBe(false);
    expect(screen.getByTestId("content-description-toggle").textContent).toBe("收起");
  });

  it("shows the truncation note only when expanded and truncated", () => {
    renderDescription(LONG, { px: 200, truncated: true });
    expect(screen.queryByTestId("content-description-truncated")).toBeNull();
    fireEvent.click(screen.getByTestId("content-description-toggle"));
    const note = screen.getByTestId("content-description-truncated");
    expect(note.textContent).toBe("原简介较长，这里只保留了前 10000 个字符");
    // After the text, before 「收起」.
    expect(note.previousElementSibling).toBe(screen.getByTestId("content-description-text"));
    expect(note.nextElementSibling).toBe(screen.getByTestId("content-description-toggle-row"));
  });

  it("omits the truncation note when the text is complete", () => {
    renderDescription(LONG, { px: 200, truncated: false });
    fireEvent.click(screen.getByTestId("content-description-toggle"));
    expect(screen.queryByTestId("content-description-truncated")).toBeNull();
  });

  it("re-checks the overflow when the width changes", () => {
    const { container } = renderDescription(LONG, { px: 40 });
    expect(screen.queryByTestId("content-description-toggle")).toBeNull();
    expect(container.querySelectorAll("a")).toHaveLength(2);
    contentPx = 200;
    act(() => resize?.());
    expect(screen.getByTestId("content-description-toggle").textContent).toBe("展开");
    expect(container.querySelector("a")).toBeNull();
    contentPx = 40;
    act(() => resize?.());
    expect(screen.queryByTestId("content-description-toggle")).toBeNull();
  });

  it("still measures once where ResizeObserver does not exist", () => {
    vi.stubGlobal("ResizeObserver", undefined);
    renderDescription(LONG, { px: 200 });
    expect(screen.getByTestId("content-description-toggle").textContent).toBe("展开");
  });

  it("keeps line breaks and source order in its text", () => {
    const text = "مرحبا بكم https://example.com/ar في القناة\nسطر ثان";
    renderDescription(text, { px: 20 });
    const block = screen.getByTestId("content-description-text");
    expect(block.textContent).toBe(text);
    expect(block.className).toContain("whitespace-pre-wrap");
    expect(block.className).toContain("[unicode-bidi:plaintext]");
    expect(screen.getByRole("link").textContent).toBe("https://example.com/ar");
  });

  it("only ever puts http(s) hrefs on its links", () => {
    const { container } = renderDescription("javascript:alert(1) mailto:a@b.c ftp://x.org https://ok.example.com <a href=x>", { px: 20 });
    const links = [...container.querySelectorAll("a")];
    expect(links.map((link) => link.getAttribute("href"))).toEqual(["https://ok.example.com/"]);
    expect(links.every((link) => link.getAttribute("rel") === "noopener noreferrer")).toBe(true);
    expect(screen.getByTestId("content-description-text").textContent).toContain("<a href=x>");
  });
});
