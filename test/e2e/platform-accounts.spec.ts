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

test("Xiaohongshu's 登录 opens its official page straight from the row, the dialog repeating the risk, and the row turns valid once stored", async ({ page }) => {
  const mock = await open(page, { methods: SAME_MACHINE, hostStatuses: ["waiting", "confirmed"] });
  const xiaohongshu = row(page, "xiaohongshu");
  const login = xiaohongshu.getByTestId("official-login-xiaohongshu");
  await expect(login).toHaveText("登录");
  // One split button: the login half, then the chevron half that opens the other ways.
  await expect(page.getByTestId("account-toggle-xiaohongshu")).toHaveAccessibleName("更多登录方式");
  await expect(page.getByTestId("account-toggle-xiaohongshu")).toHaveText("");
  await login.click();
  await expect(page.getByTestId("account-toggle-xiaohongshu")).toHaveAttribute("aria-expanded", "false");
  const dialog = loginDialog(page);
  await expect(dialog.getByRole("heading", { name: "在小红书官网登录" })).toBeVisible();
  await expect(dialog.getByTestId("xiaohongshu-login-risk")).toHaveText("使用登录信息访问可能触发小红书对账号的风控，建议使用不常用的账号");
  await expect(dialog.getByTestId("official-login-use-qr")).toHaveCount(0);
  await expect(dialog).toBeHidden({ timeout: 15_000 });
  await expect(page.getByTestId("account-xiaohongshu")).toHaveText("登录有效");
  expect(mock.requests.filter((request) => request.startsWith("POST"))).toEqual(["POST /api/platform-accounts/xiaohongshu/host-login"]);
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
  // The official page opens from the row's own button, so the panel lists only the cookie import.
  await expect(panel.getByTestId("way-official-xiaohongshu")).toHaveCount(0);
  await expect(page.getByTestId("account-ways-xiaohongshu").getByRole("listitem")).toHaveCount(1);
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

test("a logged-in Xiaohongshu is managed like bilibili: notices, then check · log in again · remove, then the cookie import", async ({ page }) => {
  const mock = await open(page, { methods: SAME_MACHINE, loggedIn: ["bilibili", "xiaohongshu"] });
  const buttons = (platform: string) => page.getByTestId(`account-manage-${platform}`).getByRole("button");
  await page.getByTestId("account-toggle-xiaohongshu").click();
  const panel = page.getByTestId("account-panel-xiaohongshu");
  await expect(panel.getByTestId("xiaohongshu-import-risk")).toBeVisible();
  await expect(buttons("xiaohongshu")).toHaveText(["重新检测", "重新登录", "移除登录"]);
  await expect(page.getByTestId("account-ways-xiaohongshu").getByRole("listitem")).toHaveCount(1);
  await expect(panel.getByTestId("way-official-xiaohongshu")).toHaveCount(0);
  await expect(panel.getByTestId("cookies-disclosure-xiaohongshu")).toBeVisible();
  // The notices come first, above every button in the panel.
  const riskBox = await panel.getByTestId("xiaohongshu-import-risk").boundingBox();
  const manageBox = await page.getByTestId("account-manage-xiaohongshu").boundingBox();
  if (riskBox === null || manageBox === null) throw new Error("no box for the panel parts");
  expect(riskBox.y + riskBox.height).toBeLessThanOrEqual(manageBox.y);

  // 重新登录 opens the official page, as the row's own button did before logging in; closing gives focus back to it.
  const relogin = panel.getByTestId("official-login-xiaohongshu");
  await relogin.focus();
  await page.keyboard.press("Enter");
  const dialog = loginDialog(page);
  await expect(dialog.getByRole("heading", { name: "在小红书官网登录" })).toBeVisible();
  await expect(dialog.getByRole("status")).toHaveText("正在等待登录…");
  await expect(dialog.getByTestId("xiaohongshu-login-risk")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(relogin).toBeFocused();
  await expect.poll(() => mock.requests.filter((request) => request.startsWith("DELETE"))).toEqual(["DELETE /api/platform-accounts/xiaohongshu/host-login/xiaohongshu-attempt"]);

  // Bilibili's managed panel has the same buttons and, its official page offering a QR code of its own, lists no QR login either.
  await page.getByTestId("account-toggle-bilibili").click();
  await expect(buttons("bilibili")).toHaveText(["重新检测", "重新登录", "移除登录"]);
  await expect(page.getByTestId("account-ways-bilibili").getByRole("listitem")).toHaveCount(1);
  await expect(page.getByTestId("way-qr-bilibili")).toHaveCount(0);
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
  // Narrow: Xiaohongshu's split button sits inside its row, under the text.
  const rowBox = await row(page, "xiaohongshu").boundingBox();
  const toggleBox = await page.getByTestId("account-toggle-xiaohongshu").boundingBox();
  if (rowBox === null || toggleBox === null) throw new Error("no box for the row");
  expect(toggleBox.x + toggleBox.width).toBeLessThanOrEqual(rowBox.x + rowBox.width + 0.5);
  // Its dialog, the longest with the risk above the state, fits as well.
  await row(page, "xiaohongshu").getByTestId("official-login-xiaohongshu").click();
  await expect(loginDialog(page).getByRole("status")).toHaveText("正在等待登录…");
  await expect(loginDialog(page).getByTestId("xiaohongshu-login-risk")).toBeVisible();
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

    const login = row(page, "xiaohongshu").getByTestId("official-login-xiaohongshu");
    await measure("row login button", login);

    await page.getByTestId("account-toggle-xiaohongshu").click();
    const panel = page.getByTestId("account-panel-xiaohongshu");
    await measure("ways heading", panel.getByText("登录方式", { exact: true }));
    await measure("cookies title", panel.getByText("导入 cookies.txt 或 Cookie 请求头", { exact: true }));
    await measure("risk", panel.getByTestId("xiaohongshu-import-risk").locator("p"));

    await login.click();
    const dialog = loginDialog(page);
    await measure("dialog risk", dialog.getByTestId("xiaohongshu-login-risk").locator("p"));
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
