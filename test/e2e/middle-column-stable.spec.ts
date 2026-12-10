import { expect, test, type Page } from "@playwright/test";
import { installMockBackend, LOCAL_CONTENT } from "./mock-backend.ts";

// Playwright hides scrollbars in headless Chromium, so a scrollbar never takes width there.
// The desktop client's WebView2 draws classic scrollbars that do, and only with them does a
// width-driven player height feed back into the width it was measured from.
test.use({ launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } });

interface Settled {
  /** Distinct middle-scroller widths, player heights and document widths seen over the frames. */
  widths: number[];
  heights: number[];
  documentWidths: number[];
}

/** Samples the layout over a run of animation frames once the resize has had a few frames to settle. */
function sampleLayout(page: Page): Promise<Settled> {
  return page.evaluate(
    () =>
      new Promise<Settled>((resolve) => {
        const player = document.querySelector<HTMLElement>('[data-testid="player-local"]');
        const scroller = player?.closest<HTMLElement>(".overflow-auto") ?? null;
        const widths = new Set<number>();
        const heights = new Set<number>();
        const documentWidths = new Set<number>();
        let frame = 0;
        const tick = (): void => {
          if (frame >= 6) {
            widths.add(scroller?.clientWidth ?? -1);
            heights.add(Math.round(player?.getBoundingClientRect().height ?? -1));
            documentWidths.add(document.documentElement.clientWidth);
          }
          frame += 1;
          if (frame < 20) requestAnimationFrame(tick);
          else resolve({ widths: [...widths], heights: [...heights], documentWidths: [...documentWidths] });
        };
        requestAnimationFrame(tick);
      }),
  );
}

// Each band is a run of window widths where, before the fix, the player's height and a
// scrollbar kept toggling each other: the middle column's own scrollbar (three columns at 900
// px high, the drawer layout at 800 px), and a visually hidden label in the docked chat that
// escaped the column's clipping and gave the whole document a scrollbar (three columns at 900).
const BANDS = [
  { height: 900, from: 1695, to: 1715 },
  { height: 900, from: 1776, to: 1796 },
  { height: 800, from: 1030, to: 1049 },
];

test("the middle column settles at every width: a scrollbar never sets the player resizing back and forth", async ({ page }) => {
  test.setTimeout(180_000);
  await installMockBackend(page, { mode: "server" });
  for (const band of BANDS) {
    await page.setViewportSize({ width: band.from, height: band.height });
    await page.goto(`/contents/${LOCAL_CONTENT}`);
    await expect(page.getByTestId("player-local").locator("video")).toBeAttached();
    for (let width = band.from; width <= band.to; width += 1) {
      await page.setViewportSize({ width, height: band.height });
      const settled = await sampleLayout(page);
      expect(settled, `${width}×${band.height}`).toEqual({
        widths: [expect.any(Number)],
        heights: [expect.any(Number)],
        documentWidths: [width],
      });
    }
  }
});

test("inside the app shell the document never scrolls; the sign-in page still can", async ({ page }) => {
  await installMockBackend(page, { mode: "server" });
  await page.goto(`/contents/${LOCAL_CONTENT}`);
  await expect(page.getByTestId("player-local")).toBeAttached();
  const overflow = () => page.evaluate(() => [getComputedStyle(document.documentElement).overflowY, getComputedStyle(document.body).overflowY]);
  expect(await overflow()).toEqual(["hidden", "hidden"]);
  // Signed out: the session check answers 401, so the sign-in page stays on screen.
  await page.route("**/api/auth/me", (route) =>
    route.fulfill({ status: 401, json: { error: { class: "unauthenticated", code: "unauthenticated", retryDisposition: "never", userMessage: "" } } }),
  );
  await page.goto("/login");
  await expect(page.getByTestId("login-form")).toBeVisible();
  expect(await overflow()).toEqual(["visible", "visible"]);
});
