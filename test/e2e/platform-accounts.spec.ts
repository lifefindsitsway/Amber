import { expect, test, type Locator, type Page } from "@playwright/test";
import { THEMES, type Theme } from "../../src/shared/dto/settings.ts";
import { contrastOf } from "./contrast.ts";
import { installMockBackend } from "./mock-backend.ts";
import { installPlatformAccountsMock, SAME_MACHINE, type PlatformAccountsMockOptions } from "./mock-platform-accounts.ts";

/*
 * The platform accounts page in the browser: which login each kind of visit is offered, the
 * official-page waiting dialog from start to a stored login, its fallback when no browser can be
 * opened, the folded cookie import, and how all of it reads in every theme and at 420 px.
 */

const PAGE = "/settings/platform-accounts";
const MIN_CONTRAST = 4.5;

async function open(page: Page, options?: PlatformAccountsMockOptions, theme: Theme = "light"): Promise<{ requests: string[] }> {
  await installMockBackend(page, { mode: "server" });
  await page.route("**/api/settings", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ theme, language: "zh-CN", shortcuts: {}, updatedAt: 0 }) });
  });
  const mock = options === undefined ? { requests: [] } : await installPlatformAccountsMock(page, options);
  await page.goto(PAGE);
  await expect(page.getByTestId("account-row-bilibili")).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  return mock;
}

const row = (page: Page, platform: string) => page.getByTestId(`account-row-${platform}`);
const loginDialog = (page: Page) => page.getByTestId("official-login-dialog");

test("a server opened from elsewhere offers the QR login as the main button", async ({ page }) => {
  await open(page);
  const bilibili = row(page, "bilibili");
  await expect(bilibili.getByRole("button", { name: "扫码登录" })).toBeVisible();
  await expect(page.getByTestId("official-login-bilibili")).toHaveCount(0);
  await page.getByTestId("account-toggle-bilibili").click();
  await expect(page.getByTestId("account-ways-bilibili").getByRole("listitem")).toHaveCount(1);
  await expect(page.getByTestId("cookies-trust-hint")).toBeVisible();
});

test("on the server's own machine, 登录 opens the official page, waits, and the row turns valid once stored", async ({ page }) => {
  const mock = await open(page, { methods: SAME_MACHINE, hostStatuses: ["waiting", "checking", "confirmed"] });
  const login = page.getByTestId("official-login-bilibili");
  await expect(login).toHaveText("登录");
  await expect(row(page, "bilibili").getByRole("button", { name: "扫码登录" })).toHaveCount(0);
  await login.click();
  const dialog = loginDialog(page);
  await expect(dialog.getByRole("heading", { name: "在 Bilibili 官网登录" })).toBeVisible();
  await expect(page.getByTestId("official-login-site")).toContainText("passport.bilibili.com");
  await expect(dialog.getByRole("status")).toHaveText("正在等待登录…");
  await expect(dialog.getByRole("status")).toHaveText("正在向 Bilibili 确认登录…");
  await expect(dialog).toBeHidden({ timeout: 15_000 });
  await expect(page.getByTestId("account-bilibili")).toHaveText("登录有效");
  expect(mock.requests.filter((request) => request.startsWith("DELETE"))).toEqual([]);
});

test("when no browser can be opened, the dialog says so and leads to the cookie form", async ({ page }) => {
  await open(page, { methods: SAME_MACHINE, hostStart: "no_browser" });
  await page.getByTestId("official-login-bilibili").click();
  const dialog = loginDialog(page);
  await expect(dialog.getByRole("status")).toHaveText("这台电脑上没有找到 Chrome、Chromium 或 Edge");
  await expect(dialog.getByTestId("official-login-use-qr")).toBeVisible();
  await dialog.getByRole("button", { name: "导入 cookies" }).click();
  await expect(dialog).toBeHidden();
  const field = page.getByTestId("account-panel-bilibili").getByLabel("导入 cookies.txt 或 Cookie 请求头");
  await expect(field).toBeFocused();
});

test("the cookie import is folded at the end of the ways in until asked for", async ({ page }) => {
  await open(page, { methods: SAME_MACHINE });
  await page.getByTestId("account-toggle-xiaohongshu").click();
  const panel = page.getByTestId("account-panel-xiaohongshu");
  await expect(panel.getByTestId("xiaohongshu-import-risk")).toBeVisible();
  await expect(panel.getByTestId("way-official-xiaohongshu")).toBeVisible();
  await expect(panel.locator("textarea")).toHaveCount(0);
  const disclosure = panel.getByTestId("cookies-disclosure-xiaohongshu");
  await expect(disclosure).toHaveAttribute("aria-expanded", "false");
  await disclosure.click();
  await expect(disclosure).toHaveAttribute("aria-expanded", "true");
  await expect(panel.locator("textarea")).toBeVisible();
});

test("the keyboard goes into the dialog and back to the button that opened it; closing cancels", async ({ page }) => {
  const mock = await open(page, { methods: SAME_MACHINE });
  const login = page.getByTestId("official-login-bilibili");
  await login.focus();
  await page.keyboard.press("Enter");
  const dialog = loginDialog(page);
  await expect(dialog.getByRole("status")).toHaveText("正在等待登录…");
  expect(await dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(login).toBeFocused();
  await expect.poll(() => mock.requests.filter((request) => request.startsWith("DELETE"))).toEqual(["DELETE /api/platform-accounts/bilibili/host-login/bilibili-attempt"]);
});

test("at 420 px the list, an open panel and the dialog fit without sideways scrolling", async ({ page }) => {
  await page.setViewportSize({ width: 420, height: 860 });
  // A window this narrow is used with the sidebar folded to its icons.
  await page.addInitScript(() => localStorage.setItem("amber.sidebar.collapsed", "1"));
  await open(page, { methods: SAME_MACHINE });
  const fits = async (locator: Locator) => expect(await locator.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.getByTestId("account-toggle-xiaohongshu").click();
  await page.getByTestId("cookies-disclosure-xiaohongshu").click();
  await expect(page.locator("#cookies-xiaohongshu")).toBeVisible();
  for (const platform of ["bilibili", "youtube", "xiaohongshu", "douyin"]) await fits(row(page, platform));
  await fits(page.getByTestId("platform-account-list"));
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  // Narrow: the way's button sits under its text, inside the panel.
  const way = page.getByTestId("way-official-xiaohongshu");
  const wayBox = await way.boundingBox();
  const buttonBox = await way.getByRole("button").boundingBox();
  if (wayBox === null || buttonBox === null) throw new Error("no box for the way row");
  expect(buttonBox.x + buttonBox.width).toBeLessThanOrEqual(wayBox.x + wayBox.width + 0.5);
  await page.getByTestId("official-login-bilibili").click();
  await expect(loginDialog(page).getByRole("status")).toHaveText("正在等待登录…");
  await fits(loginDialog(page));
  const dialogBox = await loginDialog(page).boundingBox();
  if (dialogBox === null) throw new Error("no box for the dialog");
  expect(dialogBox.x).toBeGreaterThanOrEqual(0);
  expect(dialogBox.x + dialogBox.width).toBeLessThanOrEqual(420);
});

for (const theme of THEMES) {
  test(`the rows, the panel and the waiting dialog read clearly in the ${theme} theme`, async ({ page }, info) => {
    await open(page, { methods: SAME_MACHINE }, theme);
    const ratios: Record<string, number> = {};
    const measure = async (name: string, locator: Locator): Promise<void> => {
      await expect(locator).toBeVisible();
      ratios[name] = Math.round((await contrastOf(locator)) * 100) / 100;
    };
    await measure("row detail", page.getByTestId("account-detail-bilibili"));
    await measure("row status", page.getByTestId("account-bilibili"));
    // The main button (a gradient fill) and link-coloured text actions are shared looks, measured with the design tokens.

    await page.getByTestId("account-toggle-xiaohongshu").click();
    const panel = page.getByTestId("account-panel-xiaohongshu");
    await measure("ways heading", panel.getByText("登录方式", { exact: true }));
    await measure("way title", panel.getByText("在小红书官网登录", { exact: true }));
    await measure("way description", panel.getByText("扫码或手机号验证码登录", { exact: true }));
    await measure("way button", page.getByTestId("official-login-xiaohongshu"));
    await measure("cookies title", panel.getByText("导入 cookies.txt 或 Cookie 请求头", { exact: true }));
    await measure("risk", panel.getByTestId("xiaohongshu-import-risk").locator("p"));

    await page.getByTestId("official-login-xiaohongshu").click();
    const dialog = loginDialog(page);
    await measure("dialog title", dialog.getByRole("heading"));
    await measure("dialog site", page.getByTestId("official-login-site").locator("span").last());
    await measure("dialog status", dialog.getByRole("status").locator("span").last());
    await measure("dialog note", dialog.getByText("登录成功后窗口会自动关闭；也可以登录完成后直接关掉它。"));
    await measure("dialog trust", dialog.getByTestId("login-trust").locator("span"));

    info.annotations.push({ type: "contrast", description: JSON.stringify(ratios) });
    console.log(`contrast ${theme}: ${JSON.stringify(ratios)}`);
    for (const [name, ratio] of Object.entries(ratios)) {
      expect.soft(ratio, `${name} in ${theme}`).toBeGreaterThanOrEqual(MIN_CONTRAST);
    }
  });
}
