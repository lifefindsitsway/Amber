import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { linkify } from "../linkify.ts";

/**
 * A platform's own description of a video, shown under the title as an extension of it:
 * untrusted plain text, its line breaks kept, http(s) URLs as links. It spans the full width
 * of the column it sits in, edge to edge with the player and the title, and follows that
 * width as the column is resized.
 *
 * Collapsed it is clipped at three lines and offers to expand only when it actually
 * overflows, re-checked whenever the width changes. Expanded it opens inline at full length
 * and scrolls with the column itself: there is no inner scrolling box, so the page never has
 * two scrollbars. Its 「收起」 sits at the end of the text and sticks to the bottom of the
 * column while the end is out of view, so collapsing is always one click away; collapsing
 * brings the description's start back into view if it had scrolled above the column.
 *
 * Links appear only when nothing is clipped: a link hidden behind the clamp would still take
 * keyboard focus. Links are ordinary `target="_blank"` anchors, which the desktop client's
 * global click handler hands to the system browser.
 */
export function PlainDescription(props: { text: string; truncated: boolean; maxChars: number; className?: string }) {
  const { t } = useTranslation();
  const { text, truncated, maxChars, className } = props;
  const textId = `${useId()}-text`;
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const [stuck, setStuck] = useState(false);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  // Set by a collapse, read once the collapsed layout exists.
  const revealStart = useRef(false);
  const parts = useMemo(() => linkify(text), [text]);
  const showLinks = expanded || !overflowing;

  // Measured before paint so the toggle and the plain-text fallback never flash; re-measured
  // whenever the width changes, since the same text clips at three lines only when narrow.
  // Expanded, nothing clips, so only the collapsed layout is measured.
  useLayoutEffect(() => {
    const wrapper = wrapperRef.current;
    if (wrapper === null || expanded) return undefined;
    const measure = (): void => {
      const target = textRef.current;
      if (target !== null) setOverflowing(target.scrollHeight > target.clientHeight);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(wrapper);
    return () => observer.disconnect();
  }, [expanded, text, truncated]);

  // After collapsing from far down a long description, its start may sit above the column's
  // visible area; scroll it back so the reader lands on what they just folded. Instant, not
  // smooth: the content has already jumped, and a glide on top of that would only disorient.
  useLayoutEffect(() => {
    if (expanded || !revealStart.current) return;
    revealStart.current = false;
    const wrapper = wrapperRef.current;
    if (wrapper === null) return;
    if (wrapper.getBoundingClientRect().top < visibleTop(wrapper) - 0.5) wrapper.scrollIntoView({ block: "nearest", behavior: "instant" });
    toggleRef.current?.focus({ preventScroll: true });
  }, [expanded]);

  // The collapse row is sticky while expanded; it is "stuck" exactly when the description's
  // end is out of view. A marker at that end tells which: the row only then shows its divider,
  // so in its natural place it reads as plain text like the rest.
  useLayoutEffect(() => {
    const end = endRef.current;
    if (!expanded || end === null || typeof IntersectionObserver === "undefined") {
      setStuck(false);
      return undefined;
    }
    const observer = new IntersectionObserver((entries) => {
      const entry = entries.at(-1);
      if (entry !== undefined) setStuck(!entry.isIntersecting);
    });
    observer.observe(end);
    return () => observer.disconnect();
  }, [expanded]);

  if (text === "") return null;
  const toggle = (): void => {
    if (expanded) revealStart.current = true;
    setExpanded((value) => !value);
  };
  return (
    <div
      ref={wrapperRef}
      className={["relative mt-1 text-sm leading-[1.7] text-muted", className].filter(Boolean).join(" ")}
      data-testid="content-description"
    >
      <div
        ref={textRef}
        id={textId}
        className={`whitespace-pre-wrap wrap-anywhere [unicode-bidi:plaintext] ${expanded ? "" : "line-clamp-3"}`}
        data-testid="content-description-text"
      >
        {showLinks
          ? parts.map((part, index) =>
              part.kind === "link" ? (
                <a key={index} href={part.href} target="_blank" rel="noopener noreferrer" className="text-link underline-offset-2 hover:underline">
                  {part.text}
                </a>
              ) : (
                part.text
              ),
            )
          : text}
      </div>
      {expanded && truncated ? (
        <p className="mt-1 text-xs" data-testid="content-description-truncated">
          {t("contentView.description.truncated", { count: maxChars })}
        </p>
      ) : null}
      {expanded || overflowing ? (
        // One element whether expanded or not, so the button keeps the focus across the toggle.
        // Expanded, its ground is always the page's own surface: invisible in its natural place,
        // and already opaque in the frame it sticks, before the observer reports it. The border
        // is always there, only coloured while stuck, so sticking never shifts the layout.
        <div
          className={`border-t py-1 ${expanded ? "sticky bottom-0 bg-surface" : ""} ${stuck ? "border-line" : "border-transparent"}`}
          data-stuck={stuck ? "" : undefined}
          data-testid="content-description-toggle-row"
        >
          <button
            ref={toggleRef}
            type="button"
            className="rounded text-xs leading-5 text-link outline-none underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-accent"
            aria-expanded={expanded}
            aria-controls={textId}
            onClick={toggle}
            data-testid="content-description-toggle"
          >
            {t(expanded ? "contentView.description.collapse" : "contentView.description.expand")}
          </button>
        </div>
      ) : null}
      {expanded ? <div ref={endRef} className="pointer-events-none absolute inset-x-0 bottom-0 h-px" aria-hidden="true" /> : null}
    </div>
  );
}

/** The top of the area `element` is visible in: the lowest top edge among its clipping scroll ancestors and the viewport. */
function visibleTop(element: Element): number {
  let top = 0;
  for (let node = element.parentElement; node !== null; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowY;
    if (overflow === "auto" || overflow === "scroll" || overflow === "hidden") top = Math.max(top, node.getBoundingClientRect().top + node.clientTop);
  }
  return top;
}
