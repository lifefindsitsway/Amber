import { expect, test, type Page } from "@playwright/test";
import { networkStatusDtoSchema, type NetworkStatusDto } from "../../src/shared/dto/network.ts";
import { THEMES, type Theme } from "../../src/shared/dto/settings.ts";
import { contrastOf } from "./contrast.ts";
import { installMockBackend } from "./mock-backend.ts";

const PROXY = "127.0.0.1:7890";
const COLLAPSED_KEY = "amber.sidebar.collapsed";
/** WCAG AA for the small text of the line. */
const AA = 4.5;

/** Answers the status read with `status`, over the mock backend's default (no proxy). */
async function withStatus(page: Page, status: NetworkStatusDto | (() => NetworkStatusDto)): Promise<void> {
  await page.route("**/api/network/status", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(networkStatusDtoSchema.parse(typeof status === "function" ? status() : status)) }),
  );
}

async function withTheme(page: Page, theme: Theme): Promise<void> {
  await page.route("**/api/settings", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ theme, language: "zh-CN", shortcuts: {}, updatedAt: 0 }) });
  });
}

async function collapse(page: Page): Promise<void> {
  await page.addInitScript((key) => localStorage.setItem(key, "1"), COLLAPSED_KEY);
}

test.describe("sidebar network status", () => {
  test("sits under the 设置 card on every page, beside its button: clicking it opens no menu", async ({ page }) => {
    await installMockBackend(page);
    await page.goto("/library");
    const card = page.getByTestId("account-card");
    const status = page.getByTestId("sidebar-network-status");
    await expect(card).toHaveText("设置");
    await expect(status).toHaveText("直连");
    await expect(status).toHaveAttribute("aria-label", "直连（系统代理未开启）");
    await expect(status).toHaveAttribute("data-tone", "plain");

    // Right under the card, its mark in the card's icon column and its words in the card's text column.
    const cardBox = await card.boundingBox();
    const statusBox = await status.boundingBox();
    const cardIcon = await card.locator("svg").boundingBox();
    const mark = await status.locator("[data-mark]").boundingBox();
    if (cardBox === null || statusBox === null || cardIcon === null || mark === null) throw new Error("sidebar footer not laid out");
    expect(statusBox.y).toBeGreaterThanOrEqual(cardBox.y + cardBox.height);
    expect(statusBox.y - (cardBox.y + cardBox.height)).toBeLessThanOrEqual(8);
    expect(Math.abs(mark.x + mark.width / 2 - (cardIcon.x + cardIcon.width / 2))).toBeLessThanOrEqual(1);

    await status.click();
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(card).toHaveAttribute("aria-expanded", "false");

    // The same line on other pages; the model settings no longer carry one of their own.
    await page.goto("/settings/models");
    await expect(page.getByTestId("sidebar-network-status")).toHaveText("直连");
    await expect(page.getByTestId("profile-card").first()).toBeVisible();
    await expect(page.getByTestId("network-status")).toHaveCount(0);
  });

  test("gives the full sentence and the latest request through the proxy on hover and keyboard focus", async ({ page }) => {
    await installMockBackend(page);
    await withStatus(page, () => ({ source: "system", state: "manual", proxy: { http: PROXY, https: PROXY }, lastProxyOutcome: { ok: true, at: Date.now() - 5 * 60_000, seq: 1 } }));
    await page.goto("/library");
    const status = page.getByTestId("sidebar-network-status");
    await expect(status).toHaveText(`代理 ${PROXY}`);

    await status.hover();
    const tip = page.getByRole("tooltip");
    // A card of label and value rows, not the line's words again.
    const card = tip.getByTestId("sidebar-network-card");
    await expect(card).toContainText("出口系统代理");
    await expect(card).toContainText(`地址${PROXY}`);
    await expect(card).toContainText("最近5 分钟前请求成功");
    // Beside the line, to the right of the sidebar: it covers none of the entries above.
    const sidebarBox = await page.getByTestId("sidebar").boundingBox();
    const tipBox = await tip.boundingBox();
    if (sidebarBox === null || tipBox === null) throw new Error("not laid out");
    expect(tipBox.x).toBeGreaterThanOrEqual(sidebarBox.x + sidebarBox.width - 1);
    await page.mouse.move(600, 400);
    await expect(tip).toHaveCount(0);

    // Keyboard: Tab from the account card lands on the line and opens the same tooltip.
    await page.getByTestId("account-card").focus();
    await page.keyboard.press("Tab");
    await expect(status).toBeFocused();
    await expect(page.getByRole("tooltip")).toContainText(`地址${PROXY}`);
  });

  test("shows a failed proxy first, in the danger colour, and never in the success colour", async ({ page }) => {
    await installMockBackend(page);
    await withStatus(page, () => ({ source: "system", state: "manual", proxy: { http: PROXY, https: PROXY }, lastProxyOutcome: { ok: false, at: Date.now() - 2 * 60_000, seq: 1 } }));
    await page.goto("/library");
    const status = page.getByTestId("sidebar-network-status");
    await expect(status).toHaveText("代理连接失败");
    await expect(status).toHaveAttribute("data-tone", "danger");
    await expect(status).toHaveAttribute("aria-label", /^2 分钟前连接系统代理失败，请确认代理软件在运行$/u);
    const colours = await status.evaluate((element) => {
      const probe = document.createElement("span");
      probe.className = "text-ok";
      document.body.append(probe);
      const ok = getComputedStyle(probe).color;
      probe.remove();
      return { ok, line: getComputedStyle(element).color };
    });
    expect(colours.line).not.toBe(colours.ok);
  });

  test("keeps the last words and says they are not current when a re-read fails", async ({ page }) => {
    await installMockBackend(page);
    let fail = false;
    await page.route("**/api/network/status", (route) =>
      fail
        ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { class: "internal", code: "internal", retryDisposition: "never", userMessage: "" } }) })
        : route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ source: "system", state: "off" }) }),
    );
    await page.goto("/library");
    const status = page.getByTestId("sidebar-network-status");
    await expect(status).toHaveText("直连");
    fail = true;
    // The next read comes with the local refresh interval.
    await expect(status).toHaveAttribute("data-stale", "true", { timeout: 15_000 });
    await expect(status).toHaveText("直连");
    await expect(status).toHaveAttribute("aria-label", "直连（系统代理未开启）；状态未更新");
  });

  test("says the status is unknown when it was never read", async ({ page }) => {
    await installMockBackend(page);
    await page.route("**/api/network/status", (route) => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: { class: "internal", code: "internal", retryDisposition: "never", userMessage: "" } }) }));
    await page.goto("/library");
    const status = page.getByTestId("sidebar-network-status");
    await expect(status).toHaveText("网络状态未知");
    await expect(status).toHaveAttribute("data-tone", "unknown");
  });

  test("in server mode names the proxy by the address an administrator is given, and only says it is configured without one", async ({ page }) => {
    await installMockBackend(page, { mode: "server" });
    await withStatus(page, { source: "env", state: "manual", proxy: { http: "127.0.0.1:7890", https: "127.0.0.1:7890" } });
    await page.goto("/library");
    const status = page.getByTestId("sidebar-network-status");
    await expect(status).toHaveText("网关 127.0.0.1:7890");
    await expect(status).toHaveAttribute("aria-label", "经网关 · 127.0.0.1:7890");
  });

  test("in server mode, without the address (an ordinary user), says a proxy is configured", async ({ page }) => {
    await installMockBackend(page, { mode: "server" });
    await withStatus(page, { source: "env", state: "manual" });
    await page.goto("/library");
    const status = page.getByTestId("sidebar-network-status");
    await expect(status).toHaveText("已配置网关");
    await expect(status).toHaveAttribute("aria-label", "已配置网关");
  });

  test("collapsed, shows only the mark: focusable, named and explained by the full sentence", async ({ page }) => {
    await collapse(page);
    await installMockBackend(page);
    await withStatus(page, { source: "system", state: "unsupported", reason: "pac" });
    await page.goto("/library");
    await expect(page.getByTestId("sidebar")).toHaveAttribute("data-collapsed", "true");
    const status = page.getByTestId("sidebar-network-status");
    const sentence = "不支持 PAC，请在代理软件中关闭 PAC 模式";
    await expect(status).toHaveAttribute("aria-label", sentence);
    await expect(status).toHaveText("");
    await expect(status.locator("[data-mark]")).toHaveAttribute("data-mark", "warn");

    // The mark is centred under the card's icon, inside the icon column.
    const sidebar = await page.getByTestId("sidebar").boundingBox();
    const cardIcon = await page.getByTestId("account-card").locator("svg").boundingBox();
    const mark = await status.locator("[data-mark]").boundingBox();
    if (sidebar === null || cardIcon === null || mark === null) throw new Error("sidebar footer not laid out");
    expect(mark.x).toBeGreaterThanOrEqual(sidebar.x);
    expect(mark.x + mark.width).toBeLessThanOrEqual(sidebar.x + sidebar.width);
    expect(Math.abs(mark.x + mark.width / 2 - (cardIcon.x + cardIcon.width / 2))).toBeLessThanOrEqual(1);

    await page.getByTestId("account-card").focus();
    await page.keyboard.press("Tab");
    await expect(status).toBeFocused();
    const tip = page.getByRole("tooltip");
    await expect(tip).toHaveText(`网络${sentence}`);
    // To the right, clear of the mark: the line spans the column like the entries above it, so
    // its tooltip opens where theirs do.
    const tipBox = await page.locator("[data-radix-popper-content-wrapper]").boundingBox();
    const statusBox = await status.boundingBox();
    const cardBox = await page.getByTestId("account-card").boundingBox();
    if (tipBox === null || statusBox === null || cardBox === null) throw new Error("tooltip not laid out");
    expect(statusBox.width).toBe(cardBox.width);
    expect(tipBox.x).toBeGreaterThanOrEqual(statusBox.x + statusBox.width);
  });

  test("keeps the footer whole in a short window: the list above gives way", async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 420 });
    await installMockBackend(page);
    await page.goto("/library");
    const status = page.getByTestId("sidebar-network-status");
    await expect(status).toHaveText("直连");
    const card = await page.getByTestId("account-card").boundingBox();
    const tasks = await page.getByTestId("sidebar-tasks").boundingBox();
    const row = await page.getByTestId("sidebar-network").boundingBox();
    if (card === null || tasks === null || row === null) throw new Error("sidebar footer not laid out");
    expect(tasks.height).toBeGreaterThanOrEqual(32);
    expect(card.height).toBeGreaterThanOrEqual(32);
    expect(row.height).toBeGreaterThanOrEqual(24);
    expect(card.y).toBeGreaterThanOrEqual(tasks.y + tasks.height);
    expect(row.y).toBeGreaterThanOrEqual(card.y + card.height);
    expect(row.y + row.height).toBeLessThanOrEqual(420);
  });

  test("draws nothing that moves under reduced motion", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await installMockBackend(page);
    await page.goto("/library");
    const status = page.getByTestId("sidebar-network-status");
    await expect(status).toHaveText("直连");
    const motion = await status.evaluate((element) =>
      [element, ...element.querySelectorAll("*")].map((node) => {
        const style = getComputedStyle(node);
        return `${style.animationName}|${style.transitionDuration}`;
      }),
    );
    for (const entry of motion) expect(entry).toMatch(/^none\|0s(, 0s)*$/u);
  });

  for (const theme of THEMES) {
    test(`reads clearly in the ${theme} theme, for the quiet, warning and danger tones`, async ({ page }) => {
      await installMockBackend(page);
      await withTheme(page, theme);
      const statuses: NetworkStatusDto[] = [
        { source: "system", state: "off" },
        { source: "system", state: "unsupported", reason: "socks" },
        { source: "system", state: "manual", proxy: { http: PROXY, https: PROXY }, lastProxyOutcome: { ok: false, at: 1, seq: 1 } },
      ];
      let current = statuses[0] as NetworkStatusDto;
      await withStatus(page, () => current);
      await page.goto("/library");
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      const status = page.getByTestId("sidebar-network-status");
      for (const [index, tone] of (["plain", "warn", "danger"] as const).entries()) {
        current = statuses[index] as NetworkStatusDto;
        // Each tone is the page's first reading: a fresh load, no waiting on the refresh interval.
        if (index > 0) await page.reload();
        await expect(status).toHaveAttribute("data-tone", tone);
        expect(await contrastOf(status.locator(".truncate"))).toBeGreaterThanOrEqual(AA);
      }
    });
  }
});
