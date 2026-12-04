import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HOST_BROWSER_LOGIN_POLL_MS, PLATFORM_LOGIN_RECHECK_MS } from "../../../../src/shared/defaults.ts";
import { buttonClass } from "../../../../src/web/ui/button.tsx";
import type { PlatformLoginMethodsDto } from "../../../../src/shared/dto/platform-account.ts";
import type { RunMode } from "../../../../src/shared/enums.ts";
import { formatDateTime } from "../../../../src/web/format.ts";
import { PlatformAccountsSection } from "../../../../src/web/pages/settings/platform-accounts-section.tsx";
import { fakeShell } from "../../../fixtures/web/desktop-bridge.ts";
import { mockApi, renderApp, type RecordedCall } from "../../../fixtures/web/render.tsx";

vi.mock("../../../../src/web/desktop/bridge.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ...(await import("../../../fixtures/web/desktop-bridge.ts")).fakeBridge,
}));

const LEAD = "登录后，Amber 能直接读取 Bilibili 字幕，也能处理需要验证身份的视频；不登录也能处理大多数公开视频。";
const TRUST = "登录信息保存在当前 Amber 服务器，仅在信任该服务器管理员时导入";
const RISK = "使用登录信息访问可能触发小红书对账号的风控，建议使用不常用的账号";
const UNCONFIRMED = "已保存，正在确认是否有效…";
const COOKIES = "导入 cookies.txt 或 Cookie 请求头";
const SETTINGS = { theme: "light", language: "zh-CN", shortcuts: {}, updatedAt: 1 };

type LoginPlatform = "bilibili" | "youtube" | "xiaohongshu";
const LOGIN_PLATFORMS: readonly LoginPlatform[] = ["bilibili", "youtube", "xiaohongshu"];
type Account = { platform: LoginPlatform; credentialStatus: "missing" | "configured" | "unavailable"; hasCredential: boolean; status?: string; checkedAt?: number };

/** What the list offers by default: the client reads browsers, a server without the switch offers QR login. */
const METHODS: Record<RunMode, PlatformLoginMethodsDto> = {
  local: { hostLogin: [], browserCookies: ["youtube"], qrLogin: [] },
  server: { hostLogin: [], browserCookies: [], qrLogin: ["bilibili"] },
};
/** A server opened on the machine it runs on, with the host-browser switch on. */
const SAME_MACHINE: PlatformLoginMethodsDto = { hostLogin: ["bilibili", "xiaohongshu"], browserCookies: [], qrLogin: ["bilibili"] };
/** The same, for an administrator, who may also read the host's browsers. */
const SAME_MACHINE_ADMIN: PlatformLoginMethodsDto = { ...SAME_MACHINE, browserCookies: ["youtube"] };

/** A moment well inside the recheck interval, so opening the page does not check it. */
const recent = () => Date.now() - 60_000;
/** A moment just past the recheck interval. */
const stale = () => Date.now() - PLATFORM_LOGIN_RECHECK_MS - 60_000;

const NONE = (platform: LoginPlatform): Account => ({ platform, credentialStatus: "missing", hasCredential: false });
const VALID = (platform: LoginPlatform, checkedAt = recent()): Account => ({ platform, credentialStatus: "configured", hasCredential: true, status: "valid", checkedAt });
const EXPIRED = (platform: LoginPlatform, checkedAt = recent()): Account => ({ platform, credentialStatus: "configured", hasCredential: true, status: "expired", checkedAt });
const SAVED = (platform: LoginPlatform): Account => ({ platform, credentialStatus: "configured", hasCredential: true, status: "unknown" });
const allNone = () => LOGIN_PLATFORMS.map(NONE);
const STORED = { platform: "bilibili", credentialStatus: "configured", hasCredential: true, status: "unknown" } as const;

function setup(
  mode: RunMode,
  accounts: Account[] | (() => Account[]),
  extra: Parameters<typeof mockApi>[0] = {},
  route = "/settings/platform-accounts",
  methods: PlatformLoginMethodsDto | (() => PlatformLoginMethodsDto) = METHODS[mode],
) {
  const api = mockApi({
    "GET /api/version": { body: { version: "0.1.0", mode } },
    "GET /api/settings": { body: SETTINGS },
    "GET /api/platform-accounts": () => ({
      body: { accounts: typeof accounts === "function" ? accounts() : accounts, methods: typeof methods === "function" ? methods() : methods },
    }),
    ...extra,
  });
  renderApp(<PlatformAccountsSection />, { mode, route });
  return api;
}

/** Holds every login check until `release` is called, so the checking state can be seen. */
function holdChecks(): { release: () => void } {
  const answer = globalThis.fetch;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    if (String(input).endsWith("/check")) await gate;
    return answer(input, init);
  });
  return { release: () => release() };
}

const checks = (calls: RecordedCall[]) => calls.filter((call) => call.method === "POST" && call.path.endsWith("/check")).map((call) => call.path);
const lists = (calls: RecordedCall[]) => calls.filter((call) => call.method === "GET" && call.path === "/api/platform-accounts").length;
const row = (platform: string) => screen.getByTestId(`account-row-${platform}`);
const toggle = (platform: string) => screen.getByTestId(`account-toggle-${platform}`);
const panel = (platform: string) => screen.getByTestId(`account-panel-${platform}`);
const detail = (platform: string) => screen.getByTestId(`account-detail-${platform}`).textContent;
const primaryButtons = () => screen.queryAllByRole("button").filter((button) => button.className.includes("bg-accent-glow"));
/** Every class of the small outlined button: the one look all three rows' entries share. */
const OUTLINED_SM = buttonClass("secondary", "sm").split(/\s+/).filter((name) => name !== "");
const looksOutlined = (element: HTMLElement) => OUTLINED_SM.every((name) => element.classList.contains(name));
/** The ways listed in a row's open panel, by their test ids. */
const ways = (platform: string) => [...screen.getByTestId(`account-ways-${platform}`).children].map((item) => item.getAttribute("data-testid"));
/** Xiaohongshu's own login button in its row, the left half of its split button. */
const xiaohongshuLogin = () => within(row("xiaohongshu")).getByTestId("official-login-xiaohongshu");

/** Asserts a row's entry is one outlined split button: the given login half, then the unnamed chevron half that toggles the panel. */
function expectSplit(platform: string, login: HTMLElement, text: string): void {
  expect(login.textContent).toBe(text);
  expect(looksOutlined(login)).toBe(true);
  expect([...(toggle(platform).parentElement as HTMLElement).children]).toEqual([login, toggle(platform)]);
  expect(toggle(platform).textContent).toBe("");
  expect(toggle(platform).getAttribute("aria-label")).toBe("更多登录方式");
  expect(looksOutlined(toggle(platform))).toBe(true);
}

async function expand(platform: string): Promise<HTMLElement> {
  fireEvent.click(toggle(platform));
  await waitFor(() => expect(panel(platform).hidden).toBe(false));
  return panel(platform);
}

/** Unfolds the cookie import of an open panel and returns its field. */
function openCookies(opened: HTMLElement, platform: string): HTMLTextAreaElement {
  fireEvent.click(within(opened).getByTestId(`cookies-disclosure-${platform}`));
  return within(opened).getByLabelText(COOKIES) as HTMLTextAreaElement;
}

const follows = (first: Element, second: Element) => (first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

/** Advances the faked clock and lets React and the mocked fetch settle. */
async function tick(ms: number): Promise<void> {
  await act(() => vi.advanceTimersByTimeAsync(ms));
}

afterEach(() => {
  vi.useRealTimers();
});

describe("PlatformAccountsSection layout", () => {
  it("leads with one sentence, then one list of the four platforms in order, with no import form open", async () => {
    setup("server", allNone());
    await screen.findByTestId("account-row-bilibili");
    expect(screen.getByText(LEAD)).toBeTruthy();
    const list = screen.getByRole("list", { name: "平台账号" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows.map((item) => item.getAttribute("data-testid"))).toEqual(["account-row-bilibili", "account-row-youtube", "account-row-xiaohongshu", "account-row-douyin"]);
    expect(rows.map((item) => item.querySelector("p")?.textContent)).toEqual(["Bilibili", "YouTube", "小红书", "抖音"]);
    // Each row starts with its platform's mark, decorative only.
    for (const item of rows) {
      const icon = item.querySelector("svg[data-platform-icon]");
      expect(icon?.getAttribute("aria-hidden")).toBe("true");
      expect(icon?.closest("span")?.className).toContain("bg-sunken");
    }
    expect(document.querySelector("textarea")).toBeNull();
    expect(screen.queryByText(TRUST)).toBeNull();
  });

  it("shows Douyin as needing no login, with nothing to do", async () => {
    setup("server", allNone(), {}, undefined, SAME_MACHINE_ADMIN);
    await screen.findByTestId("account-row-douyin");
    expect(detail("douyin")).toBe("公开视频与合集可以直接处理");
    expect(screen.getByTestId("account-douyin").textContent).toBe("无需登录");
    expect(within(row("douyin")).queryAllByRole("button")).toHaveLength(0);
    expect(screen.queryByTestId("account-toggle-douyin")).toBeNull();
  });

  it("stands in four skeleton rows of the real rows' height while the list loads", async () => {
    vi.stubGlobal("fetch", () => new Promise(() => undefined));
    renderApp(<PlatformAccountsSection />, { mode: "server" });
    const skeleton = screen.getByTestId("platform-accounts-skeleton");
    expect(skeleton.getAttribute("role")).toBe("status");
    const rows = skeleton.querySelectorAll("[data-skeleton-row]");
    expect(rows).toHaveLength(4);
    // The same row box as the real rows: same minimum height and the same narrow-width layout.
    for (const item of rows) {
      expect(item.className).toContain("min-h-21");
      expect(item.className).toContain("@min-[480px]:flex-row");
    }
    expect(screen.getByText(LEAD)).toBeTruthy();
  });

  it("moves status and actions under the text, aligned with it, when the list is narrow", async () => {
    setup("server", allNone());
    await screen.findByTestId("account-row-bilibili");
    expect(screen.getByRole("list", { name: "平台账号" }).className).toContain("@container");
    const main = row("bilibili").firstElementChild as HTMLElement;
    expect(main.className).toContain("min-h-21");
    expect(main.className).toContain("flex-col");
    expect(main.className).toContain("@min-[480px]:flex-row");
    // bilibili's entry is one split button: its login half and its chevron half share one outline.
    const split = toggle("bilibili").parentElement as HTMLElement;
    expect([...split.children]).toEqual([within(row("bilibili")).getByRole("button", { name: "扫码登录" }), toggle("bilibili")]);
    expect(looksOutlined(toggle("bilibili"))).toBe(true);
    const aside = split.parentElement as HTMLElement;
    // 36 px icon tile plus its 12 px gap: the text column's left edge.
    expect(aside.className).toContain("pl-12");
    expect(aside.className).toContain("flex-wrap");
    expect(aside.className).toContain("@min-[480px]:pl-0");
  });
});

describe("PlatformAccountsSection states", () => {
  const time = (at: number) => formatDateTime(at, "zh-CN");

  it("says what no login means on each platform", async () => {
    setup("server", allNone());
    await screen.findByTestId("account-row-bilibili");
    expect(detail("bilibili")).toBe("字幕会用语音转录获取，消耗转录额度。登录后直接读取平台字幕，缓存清晰度也更高");
    expect(detail("youtube")).toBe("公开视频可以直接处理；平台要求验证身份时需要登录");
    expect(detail("xiaohongshu")).toBe("公开视频笔记可以直接处理；只在访问受限时才使用登录信息");
    for (const platform of LOGIN_PLATFORMS) {
      const status = screen.getByTestId(`account-${platform}`);
      expect(status.textContent).toBe("未登录");
      expect(status.querySelector("[data-dot]")?.getAttribute("data-dot")).toBe("hollow-muted");
      expect(status.querySelector("[data-dot]")?.className).toContain("border-muted");
    }
  });

  it("says what a valid login is used for and when it was confirmed", async () => {
    const at = recent();
    setup("server", LOGIN_PLATFORMS.map((platform) => VALID(platform, at)));
    await screen.findByTestId("account-row-bilibili");
    expect(detail("bilibili")).toBe(`直接读取平台字幕 · ${time(at)}确认`);
    expect(detail("youtube")).toBe(`平台要求验证身份时使用 · ${time(at)}确认`);
    expect(detail("xiaohongshu")).toBe(`只在访问受限时使用 · ${time(at)}确认`);
    for (const platform of LOGIN_PLATFORMS) {
      const status = screen.getByTestId(`account-${platform}`);
      expect(status.textContent).toBe("登录有效");
      expect(status.querySelector("[data-dot]")?.getAttribute("data-dot")).toBe("solid-ok");
      expect(status.querySelector("[data-dot]")?.className).toContain("bg-ok");
    }
  });

  it("says what an expired login costs on each platform", async () => {
    setup("server", LOGIN_PLATFORMS.map((platform) => EXPIRED(platform)));
    await screen.findByTestId("account-row-bilibili");
    expect(detail("bilibili")).toBe("登录已失效，字幕会改用语音转录。重新登录即可恢复");
    expect(detail("youtube")).toBe("登录已失效，需要验证身份的视频会处理失败");
    expect(detail("xiaohongshu")).toBe("登录已失效；公开视频笔记不受影响");
    for (const platform of LOGIN_PLATFORMS) {
      const status = screen.getByTestId(`account-${platform}`);
      expect(status.textContent).toBe("登录已失效");
      expect(status.querySelector("[data-dot]")?.getAttribute("data-dot")).toBe("solid-danger");
      expect(status.querySelector("[data-dot]")?.className).toContain("bg-danger");
    }
  });

  it("confirms a saved but unconfirmed login by itself, saying so while it does", async () => {
    let status = "unknown";
    const at = recent();
    const { calls } = setup("server", () => [NONE("bilibili"), status === "unknown" ? SAVED("youtube") : VALID("youtube", at), NONE("xiaohongshu")], {
      "POST /api/platform-accounts/youtube/check": () => {
        status = "valid";
        return { body: { status: "valid" } };
      },
    });
    const { release } = holdChecks();
    await screen.findByTestId("account-row-youtube");
    expect(detail("youtube")).toBe(UNCONFIRMED);
    expect(screen.getByTestId("account-youtube").textContent).toBe("正在确认…");
    release();
    await waitFor(() => expect(screen.getByTestId("account-youtube").textContent).toBe("登录有效"));
    expect(detail("youtube")).toBe(`平台要求验证身份时使用 · ${time(at)}确认`);
    expect(checks(calls)).toEqual(["/api/platform-accounts/youtube/check"]);
    // The change is read out in place.
    expect(screen.getByTestId("account-live-youtube").getAttribute("aria-live")).toBe("polite");
    expect(screen.getByTestId("account-live-youtube").textContent).toBe(`YouTube：登录有效。平台要求验证身份时使用 · ${time(at)}确认`);
  });

  it("keeps the saved state and says why when the check cannot tell", async () => {
    setup("local", [NONE("bilibili"), NONE("youtube"), SAVED("xiaohongshu")], {
      "POST /api/platform-accounts/xiaohongshu/check": { body: { status: "unknown" } },
    });
    await waitFor(() => expect(detail("xiaohongshu")).toBe("暂时无法确认登录状态（网络或平台临时问题），已保留原状态，稍后再试"));
    expect(screen.getByTestId("account-xiaohongshu").textContent).toBe("尚未确认");
  });
});

describe("PlatformAccountsSection entries", () => {
  it("starts bilibili's QR login from its row on a server without the official login, every entry the same outlined button", async () => {
    setup("server", allNone());
    await screen.findByTestId("account-row-bilibili");
    const qr = within(row("bilibili")).getByRole("button", { name: "扫码登录" });
    expect(primaryButtons()).toHaveLength(0);
    for (const entry of [qr, toggle("youtube"), toggle("xiaohongshu")]) expect(looksOutlined(entry)).toBe(true);
    // bilibili's other way in sits behind the chevron.
    expect(toggle("bilibili").getAttribute("aria-label")).toBe("更多登录方式");
    expect(toggle("youtube").textContent).toBe("导入登录信息");
    expect(toggle("youtube").className).toContain("border-line");
    expect(toggle("xiaohongshu").textContent).toBe("导入登录信息");
    expect(toggle("xiaohongshu").className).not.toContain("text-link");
    expect(screen.queryByRole("button", { name: "登录" })).toBeNull();
    // Opened panels add no main button either: import submits stay outlined.
    await expand("youtube");
    expect(primaryButtons()).toHaveLength(0);
  });

  it("opens the official login pages of bilibili and Xiaohongshu from their rows on a server opened on its own machine", async () => {
    setup("server", allNone(), {}, undefined, SAME_MACHINE);
    const login = await screen.findByTestId("official-login-bilibili");
    expectSplit("bilibili", login, "登录");
    expect(primaryButtons()).toHaveLength(0);
    expect(within(row("bilibili")).queryByRole("button", { name: "扫码登录" })).toBeNull();
    // Xiaohongshu's login page opens from the same kind of split button; YouTube reads no browser for a member.
    expectSplit("xiaohongshu", xiaohongshuLogin(), "登录");
    expect(toggle("youtube").textContent).toBe("导入登录信息");
    // The official page offers its own QR code, so the panel does not list bilibili's again.
    await expand("bilibili");
    expect(screen.queryByTestId("way-qr-bilibili")).toBeNull();
    expect(ways("bilibili")).toEqual(["account-other-ways"]);
  });

  it("opens Xiaohongshu's login page straight from its row, the dialog repeating the risk the panel states", async () => {
    const { calls } = setup(
      "server",
      allNone(),
      {
        "POST /api/platform-accounts/xiaohongshu/host-login": { body: { attemptId: "x1", expiresAt: Date.now() + 600_000 } },
        "GET /api/platform-accounts/xiaohongshu/host-login/x1": { body: { status: "waiting" } },
        "DELETE /api/platform-accounts/xiaohongshu/host-login/x1": { status: 204 },
      },
      undefined,
      SAME_MACHINE,
    );
    await screen.findByTestId("account-row-xiaohongshu");
    const login = xiaohongshuLogin();
    login.focus();
    fireEvent.click(login);
    const dialog = await screen.findByRole("dialog", { name: "在小红书官网登录" });
    // Started at once: the panel stays closed and nothing else was asked of the server.
    expect(toggle("xiaohongshu").getAttribute("aria-expanded")).toBe("false");
    await waitFor(() => expect(within(dialog).getByRole("status").textContent).toBe("正在等待登录…"));
    expect(calls.filter((call) => call.method === "POST").map((call) => call.path)).toEqual(["/api/platform-accounts/xiaohongshu/host-login"]);
    const risk = within(dialog).getByTestId("xiaohongshu-login-risk");
    expect(risk.textContent).toBe(RISK);
    expect(follows(risk, within(dialog).getByRole("status"))).toBe(true);
    // Xiaohongshu has no QR login of Amber's own to switch to.
    expect(within(dialog).queryByTestId("official-login-use-qr")).toBeNull();
    fireEvent.click(within(dialog).getByTestId("official-login-cancel"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(login));
    expect(calls.filter((call) => call.method === "DELETE").map((call) => call.path)).toEqual(["/api/platform-accounts/xiaohongshu/host-login/x1"]);
  });

  it("repeats the risk only in Xiaohongshu's login dialog, not in bilibili's", async () => {
    setup(
      "server",
      allNone(),
      {
        "POST /api/platform-accounts/bilibili/host-login": { body: { attemptId: "h1", expiresAt: Date.now() + 600_000 } },
        "GET /api/platform-accounts/bilibili/host-login/h1": { body: { status: "waiting" } },
      },
      undefined,
      SAME_MACHINE,
    );
    fireEvent.click(await screen.findByTestId("official-login-bilibili"));
    const dialog = await screen.findByRole("dialog", { name: "在 Bilibili 官网登录" });
    await waitFor(() => expect(within(dialog).getByRole("status").textContent).toBe("正在等待登录…"));
    expect(within(dialog).queryByText(RISK)).toBeNull();
    expect(within(dialog).queryByTestId("bilibili-login-risk")).toBeNull();
  });

  it("offers reading a browser of the server's machine to an administrator there, with a hint for that machine", async () => {
    setup("server", allNone(), {}, undefined, SAME_MACHINE_ADMIN);
    await waitFor(() => expect(toggle("youtube").textContent).toBe("从浏览器读取"));
    await expand("youtube");
    expect(ways("youtube")).toEqual(["way-browser-youtube", "account-other-ways"]);
    expect(screen.getByText("先在这台电脑上所选的浏览器里登录 YouTube；读取失败时可以在下方导入 cookies.txt。")).toBeTruthy();
  });

  it.each([
    ["a remote visitor", METHODS.server],
    ["a member on the server's machine", SAME_MACHINE],
  ])("does not offer reading a browser to %s", async (_who, methods) => {
    setup("server", allNone(), {}, undefined, methods);
    await screen.findByTestId("account-row-youtube");
    expect(toggle("youtube").textContent).toBe("导入登录信息");
    await expand("youtube");
    expect(screen.queryByTestId("browser-import")).toBeNull();
    expect(ways("youtube")).toEqual(["account-other-ways"]);
  });

  it("opens the client's bilibili and Xiaohongshu login windows from their rows, and offers reading a browser for YouTube", async () => {
    fakeShell.desktop = true;
    setup("local", allNone());
    const login = await screen.findByTestId("bilibili-login");
    expectSplit("bilibili", login, "登录");
    expect(primaryButtons()).toHaveLength(0);
    await waitFor(() => expect(toggle("youtube").textContent).toBe("从浏览器读取"));
    expectSplit("xiaohongshu", await within(row("xiaohongshu")).findByTestId("official-login-xiaohongshu"), "登录");
    expect(screen.queryByRole("button", { name: "扫码登录" })).toBeNull();
  });

  it("asks to log in again once a login has expired", async () => {
    setup("server", LOGIN_PLATFORMS.map((platform) => EXPIRED(platform)));
    await screen.findByTestId("account-row-bilibili");
    expect(primaryButtons()).toHaveLength(0);
    const relogin = within(row("bilibili")).getByRole("button", { name: "重新登录" });
    expect(toggle("youtube").textContent).toBe("重新导入");
    expect(toggle("xiaohongshu").textContent).toBe("重新导入");
    for (const entry of [relogin, toggle("youtube"), toggle("xiaohongshu")]) expect(looksOutlined(entry)).toBe(true);
  });

  it.each([
    ["a server on its own machine", "server", SAME_MACHINE_ADMIN],
    ["the client", "local", METHODS.local],
  ] as const)("asks to log in to Xiaohongshu again from its row, not to re-import, where its login page opens (%s)", async (_where, mode, methods) => {
    fakeShell.desktop = mode === "local";
    setup(mode, LOGIN_PLATFORMS.map((platform) => EXPIRED(platform)), {}, undefined, methods);
    await screen.findByTestId("account-row-xiaohongshu");
    expectSplit("xiaohongshu", await within(row("xiaohongshu")).findByTestId("official-login-xiaohongshu"), "重新登录");
    // YouTube's ways in are imports either way.
    expect(toggle("youtube").textContent).toBe("重新导入");
    // The row's button is the official page; the panel offers only what it does not.
    const opened = await expand("xiaohongshu");
    expect(ways("xiaohongshu")).toEqual(["account-other-ways"]);
    expect(within(opened).queryByTestId("official-login-xiaohongshu")).toBeNull();
    expect(within(row("xiaohongshu")).getAllByTestId("official-login-xiaohongshu")).toHaveLength(1);
  });

  it("has no main button once bilibili is logged in, and manages each login from its panel before its ways in", async () => {
    setup("server", LOGIN_PLATFORMS.map((platform) => VALID(platform)), {}, undefined, SAME_MACHINE);
    await screen.findByTestId("account-row-bilibili");
    expect(primaryButtons()).toHaveLength(0);
    for (const platform of LOGIN_PLATFORMS) expect(toggle(platform).textContent).toBe("管理");
    const opened = await expand("bilibili");
    const manage = within(opened).getByTestId("account-manage-bilibili");
    expect(within(manage).getAllByRole("button").map((button) => button.textContent)).toEqual(["重新检测", "重新登录", "移除登录"]);
    // Logging in again uses the official page, which offers its own QR code: the list keeps only the cookie import.
    expect(within(manage).getByTestId("official-login-bilibili")).toBeTruthy();
    expect(ways("bilibili")).toEqual(["account-other-ways"]);
    expect(within(opened).queryByTestId("way-qr-bilibili")).toBeNull();
    expect(within(opened).queryByTestId("qr-login-bilibili")).toBeNull();
    expect(follows(manage, within(opened).getByRole("list", { name: "登录方式" }))).toBe(true);
    expect(within(opened).queryByRole("textbox")).toBeNull();
    expect(primaryButtons()).toHaveLength(0);
  });
});

describe("PlatformAccountsSection ways in", () => {
  it.each([
    ["a remote server", "server", METHODS.server, { bilibili: ["account-other-ways"], youtube: ["account-other-ways"], xiaohongshu: ["account-other-ways"] }],
    [
      "a server on its own machine",
      "server",
      SAME_MACHINE_ADMIN,
      { bilibili: ["account-other-ways"], youtube: ["way-browser-youtube", "account-other-ways"], xiaohongshu: ["account-other-ways"] },
    ],
    ["the client", "local", METHODS.local, { bilibili: ["account-other-ways"], youtube: ["way-browser-youtube", "account-other-ways"], xiaohongshu: ["account-other-ways"] }],
  ] as const)("lists each way once, the cookie import last, on %s", async (_where, mode, methods, expected) => {
    fakeShell.desktop = mode === "local";
    setup(mode, allNone(), {}, undefined, methods);
    await screen.findByTestId("account-row-bilibili");
    if (mode === "local") await within(row("xiaohongshu")).findByTestId("official-login-xiaohongshu");
    for (const platform of LOGIN_PLATFORMS) {
      await expand(platform);
      expect(ways(platform)).toEqual(expected[platform]);
      expect(within(panel(platform)).getByRole("list", { name: "登录方式" })).toBeTruthy();
    }
  });

  it("keeps the cookie form folded until asked for, with no second QR or official-page way beside the row's button", async () => {
    setup("server", allNone(), {}, undefined, SAME_MACHINE);
    await screen.findByTestId("account-row-bilibili");
    const opened = await expand("bilibili");
    // The row's button opens bilibili's official page, whose QR code makes a listed one redundant.
    expect(within(opened).queryByTestId("way-qr-bilibili")).toBeNull();
    expect(within(opened).queryByTestId("way-official-bilibili")).toBeNull();
    expect(within(opened).queryByRole("button", { name: "扫码登录" })).toBeNull();
    const disclosure = within(opened).getByTestId("cookies-disclosure-bilibili");
    expect(disclosure.textContent).toContain(COOKIES);
    expect(disclosure.getAttribute("aria-expanded")).toBe("false");
    expect(within(opened).queryByRole("textbox")).toBeNull();
    const field = openCookies(opened, "bilibili");
    expect(disclosure.getAttribute("aria-expanded")).toBe("true");
    expect(field.closest(`#${disclosure.getAttribute("aria-controls") ?? ""}`)).not.toBeNull();
    expect(field.getAttribute("aria-describedby")).toContain("account-trust-bilibili");
    fireEvent.click(disclosure);
    expect(within(opened).queryByRole("textbox")).toBeNull();

    // Xiaohongshu's official page opens from its row, so its panel does not list it again.
    const xiaohongshu = await expand("xiaohongshu");
    expect(within(xiaohongshu).queryByTestId("way-official-xiaohongshu")).toBeNull();
    expect(within(xiaohongshu).queryByRole("button", { name: "打开登录窗口" })).toBeNull();
    expect(ways("xiaohongshu")).toEqual(["account-other-ways"]);
  });

  it("says where a login is kept and the Xiaohongshu risk at the top of the panel, before any way in", async () => {
    setup("server", allNone(), {}, undefined, SAME_MACHINE);
    await screen.findByTestId("account-row-xiaohongshu");
    expect(screen.queryByText(RISK)).toBeNull();
    const opened = await expand("xiaohongshu");
    const trust = within(opened).getByTestId("cookies-trust-hint");
    const risk = within(opened).getByText(RISK);
    expect(trust.textContent).toBe(TRUST);
    const buttons = within(opened).getAllByRole("button");
    expect(buttons.length).toBeGreaterThan(0);
    for (const button of buttons) {
      expect(follows(trust, button)).toBe(true);
      expect(follows(risk, button)).toBe(true);
    }
    // The panel's ways: only the cookie import, read with both notices.
    expect(ways("xiaohongshu")).toEqual(["account-other-ways"]);
    const field = openCookies(opened, "xiaohongshu");
    expect(field.getAttribute("aria-describedby")).toContain("cookies-xiaohongshu-risk");
    expect(field.getAttribute("aria-describedby")).toContain("account-trust-xiaohongshu");
    // Only Xiaohongshu carries the risk.
    const youtube = await expand("youtube");
    expect(within(youtube).queryByText(RISK)).toBeNull();
  });

  it("warns about Xiaohongshu in the client too, where the server hint is absent, in its panel and in its login window's dialog", async () => {
    fakeShell.desktop = true;
    fakeShell.openXiaohongshuLogin.mockReturnValue(new Promise(() => undefined));
    setup("local", allNone());
    await screen.findByTestId("account-row-xiaohongshu");
    const login = await within(row("xiaohongshu")).findByTestId("official-login-xiaohongshu");
    const opened = await expand("xiaohongshu");
    expect(follows(within(opened).getByText(RISK), within(opened).getByTestId("cookies-disclosure-xiaohongshu"))).toBe(true);
    expect(screen.queryByTestId("cookies-trust-hint")).toBeNull();
    fireEvent.click(login);
    const dialog = await screen.findByRole("dialog", { name: "在小红书官网登录" });
    expect(within(dialog).getByTestId("xiaohongshu-login-risk").textContent).toBe(RISK);
    expect(fakeShell.openXiaohongshuLogin).toHaveBeenCalledTimes(1);
  });
});

describe("PlatformAccountsSection panels", () => {
  it("opens one row at a time, moves focus into it and gives it back on Escape", async () => {
    setup("server", allNone());
    await screen.findByTestId("account-row-bilibili");
    for (const platform of LOGIN_PLATFORMS) {
      expect(toggle(platform).getAttribute("aria-expanded")).toBe("false");
      expect(toggle(platform).getAttribute("aria-controls")).toBe(`account-panel-${platform}`);
      expect(document.getElementById(`account-panel-${platform}`)).toBe(panel(platform));
      expect(panel(platform).hidden).toBe(true);
    }
    const youtube = await expand("youtube");
    expect(toggle("youtube").getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(within(youtube).getByTestId("cookies-disclosure-youtube"));
    // On a server, where the login is kept is said in the panel, beside its actions.
    expect(within(youtube).getByTestId("cookies-trust-hint").textContent).toBe(TRUST);
    expect(screen.getAllByText(TRUST)).toHaveLength(1);

    const xiaohongshu = await expand("xiaohongshu");
    expect(toggle("youtube").getAttribute("aria-expanded")).toBe("false");
    expect(toggle("xiaohongshu").getAttribute("aria-expanded")).toBe("true");
    await waitFor(() => expect(panel("youtube").hidden).toBe(true));

    const first = within(xiaohongshu).getByTestId("cookies-disclosure-xiaohongshu");
    expect(document.activeElement).toBe(first);
    const field = openCookies(xiaohongshu, "xiaohongshu");
    expect(screen.getAllByRole("textbox")).toHaveLength(1);
    fireEvent.keyDown(field, { key: "Escape" });
    expect(toggle("xiaohongshu").getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(toggle("xiaohongshu"));
    await waitFor(() => expect(panel("xiaohongshu").hidden).toBe(true));
    expect(document.querySelector("textarea")).toBeNull();
    // Opened again, the form starts folded.
    const again = await expand("xiaohongshu");
    expect(within(again).getByTestId("cookies-disclosure-xiaohongshu").getAttribute("aria-expanded")).toBe("false");
  });

  it("animates the panel's height unless reduced motion is asked for", async () => {
    setup("local", allNone());
    await screen.findByTestId("account-row-bilibili");
    const region = panel("bilibili");
    expect(region.className).toContain("duration-150");
    expect(region.className).toContain("transition-[grid-template-rows]");
    expect(region.className).toContain("motion-reduce:transition-none");
    expect(region.getAttribute("role")).toBe("region");
    expect(region.getAttribute("aria-labelledby")).toBe("account-name-bilibili");
    // The panel lines up with the text column and sits a level deeper than the list.
    const opened = await expand("bilibili");
    const body = opened.querySelector(".bg-panel") as HTMLElement;
    expect(body.className).toContain("ml-16");
    await waitFor(() => expect(region.className).toContain("grid-rows-[1fr]"));
  });

  it("keeps the cookies.txt import of bilibili last among its ways, and the server hint out of the client", async () => {
    fakeShell.desktop = true;
    setup("local", allNone());
    await screen.findByTestId("bilibili-login");
    const opened = await expand("bilibili");
    expect(ways("bilibili")).toEqual(["account-other-ways"]);
    expect(openCookies(opened, "bilibili")).toBeTruthy();
    expect(screen.queryByTestId("cookies-trust-hint")).toBeNull();
  });

  it("opens the row named by ?focus= and ignores values that are not a login platform", async () => {
    setup("server", allNone(), {}, "/settings/platform-accounts?focus=youtube");
    await screen.findByTestId("account-row-youtube");
    await waitFor(() => expect(panel("youtube").hidden).toBe(false));
    expect(toggle("youtube").getAttribute("aria-expanded")).toBe("true");
    expect(toggle("bilibili").getAttribute("aria-expanded")).toBe("false");
  });

  it.each(["douyin", "weibo", ""])("ignores ?focus=%s and shows the page as usual", async (value) => {
    setup("server", allNone(), {}, `/settings/platform-accounts?focus=${value}`);
    await screen.findByTestId("account-row-bilibili");
    for (const platform of LOGIN_PLATFORMS) expect(toggle(platform).getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector("textarea")).toBeNull();
  });
});

describe("PlatformAccountsSection automatic checks", () => {
  it("checks once on opening only the logins confirmed longer ago than the recheck interval", async () => {
    const { calls } = setup(
      "server",
      [VALID("bilibili", stale()), VALID("youtube", recent()), EXPIRED("xiaohongshu", stale())],
      {
        "POST /api/platform-accounts/bilibili/check": { body: { status: "valid" } },
        "POST /api/platform-accounts/xiaohongshu/check": { body: { status: "expired" } },
      },
    );
    const { release } = holdChecks();
    await screen.findByTestId("account-row-bilibili");
    expect(screen.getByTestId("account-bilibili").textContent).toBe("正在确认…");
    expect(screen.getByTestId("account-xiaohongshu").textContent).toBe("正在确认…");
    expect(screen.getByTestId("account-youtube").textContent).toBe("登录有效");
    release();
    await waitFor(() => expect(checks(calls)).toHaveLength(2));
    await waitFor(() => expect(screen.getByTestId("account-bilibili").textContent).toBe("登录有效"));
    // The refetched list is still old (the fake never moves its time): no second round.
    await waitFor(() => expect(lists(calls)).toBeGreaterThan(1));
    expect(checks(calls).sort()).toEqual(["/api/platform-accounts/bilibili/check", "/api/platform-accounts/xiaohongshu/check"]);
  });

  it("checks nothing when there is no login, nor for logins that cannot be read", async () => {
    const { calls } = setup("server", [NONE("bilibili"), { platform: "youtube", credentialStatus: "unavailable", hasCredential: true }, NONE("xiaohongshu")]);
    await screen.findByTestId("account-row-bilibili");
    await waitFor(() => expect(detail("youtube")).toBe("已保存但当前无法解密，请重设"));
    expect(screen.getByTestId("account-youtube").textContent).toBe("无法读取");
    expect(checks(calls)).toEqual([]);
  });
});

describe("PlatformAccountsSection logins", () => {
  it("checks or removes a login from its panel and updates the row in place", async () => {
    let removed = false;
    const at = recent();
    const { calls } = setup("local", () => [removed ? NONE("bilibili") : VALID("bilibili", at), NONE("youtube"), NONE("xiaohongshu")], {
      "POST /api/platform-accounts/bilibili/check": { body: { status: "valid" } },
      "DELETE /api/platform-accounts/bilibili": () => {
        removed = true;
        return { status: 204 };
      },
    });
    await screen.findByTestId("account-row-bilibili");
    // Local mode outside the client has neither the QR login nor the server trust hint.
    expect(screen.queryByRole("button", { name: "扫码登录" })).toBeNull();
    const opened = await expand("bilibili");
    fireEvent.click(within(opened).getByRole("button", { name: "重新检测" }));
    await waitFor(() => expect(checks(calls)).toEqual(["/api/platform-accounts/bilibili/check"]));
    await waitFor(() => expect(screen.getByTestId("account-bilibili").textContent).toBe("登录有效"));

    fireEvent.click(within(opened).getByRole("button", { name: "移除登录" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "移除登录" }));
    await waitFor(() => expect(screen.getByTestId("account-bilibili").textContent).toBe("未登录"));
    expect(calls.some((call) => call.method === "DELETE" && call.path === "/api/platform-accounts/bilibili")).toBe(true);
    expect(toggle("bilibili").getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByTestId("account-live-bilibili").textContent).toContain("Bilibili：未登录。");
    // Outside the desktop client there is no player session to clear.
    expect(fakeShell.clearBilibiliPlayerSession).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("imports pasted cookies write-only, then confirms them in place without a notice", async () => {
    const cookies = "# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tSID\t<placeholder>";
    let stored: Account = NONE("youtube");
    const at = recent();
    const { calls } = setup("server", () => [NONE("bilibili"), stored, NONE("xiaohongshu")], {
      "PUT /api/platform-accounts/youtube/cookies": () => {
        stored = SAVED("youtube");
        return { body: stored };
      },
      "POST /api/platform-accounts/youtube/check": () => {
        stored = VALID("youtube", at);
        return { body: { status: "valid" } };
      },
    });
    await screen.findByTestId("account-row-youtube");
    const opened = await expand("youtube");
    const field = openCookies(opened, "youtube");
    fireEvent.change(field, { target: { value: cookies } });
    fireEvent.click(within(field.closest("form") as HTMLFormElement).getByRole("button", { name: "导入" }));
    await waitFor(() => expect(screen.getByTestId("account-youtube").textContent).toBe("登录有效"));
    // A pasted import is stored as is and confirmed afterwards: no `confirm`.
    expect(calls.find((call) => call.method === "PUT")?.body).toEqual({ value: cookies });
    expect(checks(calls)).toEqual(["/api/platform-accounts/youtube/check"]);
    expect(toggle("youtube").getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(toggle("youtube"));
    expect(screen.getByTestId("account-live-youtube").textContent).toContain("YouTube：登录有效。");
    expect(document.body.textContent).not.toContain("SID");
    expect(screen.queryByText(/已导入|登录成功/u)).toBeNull();
  });

  it("shows a failed import in the row's panel, beside the form", async () => {
    setup("server", allNone(), {
      "PUT /api/platform-accounts/xiaohongshu/cookies": {
        status: 422,
        body: { error: { class: "invalid_request", code: "invalid_request.cookie_format", retryDisposition: "never", userMessage: "" } },
      },
    });
    await screen.findByTestId("account-row-xiaohongshu");
    const opened = await expand("xiaohongshu");
    const field = openCookies(opened, "xiaohongshu");
    fireEvent.change(field, { target: { value: "a=b" } });
    fireEvent.click(within(opened).getByRole("button", { name: "导入" }));
    const alert = await within(opened).findByRole("alert");
    expect(alert.textContent).toContain("请求参数有误");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(toggle("xiaohongshu").getAttribute("aria-expanded")).toBe("true");
  });

  it("logs in on the official page from the main button: waits, then updates the row in place once stored", async () => {
    let stored = false;
    const statuses = ["waiting", "checking", "confirmed"];
    const at = recent();
    const { calls } = setup(
      "server",
      () => [stored ? VALID("bilibili", at) : NONE("bilibili"), NONE("youtube"), NONE("xiaohongshu")],
      {
        "POST /api/platform-accounts/bilibili/host-login": { body: { attemptId: "h1", expiresAt: Date.now() + 600_000 } },
        "GET /api/platform-accounts/bilibili/host-login/h1": () => {
          const status = statuses.shift() ?? "confirmed";
          if (status === "confirmed") stored = true;
          return { body: { status } };
        },
      },
      undefined,
      SAME_MACHINE,
    );
    const login = await screen.findByTestId("official-login-bilibili");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fireEvent.click(login);
    await tick(0);
    const dialog = screen.getByRole("dialog", { name: "在 Bilibili 官网登录" });
    expect(within(dialog).getByRole("status").textContent).toBe("正在等待登录…");
    await tick(HOST_BROWSER_LOGIN_POLL_MS);
    await tick(HOST_BROWSER_LOGIN_POLL_MS);
    expect(within(dialog).getByRole("status").textContent).toBe("正在向 Bilibili 确认登录…");
    await tick(HOST_BROWSER_LOGIN_POLL_MS);
    await tick(0);
    // The dialog closed once the list was read again with the stored login.
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(lists(calls)).toBe(2);
    await tick(HOST_BROWSER_LOGIN_POLL_MS);
    expect(screen.getByTestId("account-bilibili").textContent).toBe("登录有效");
    expect(screen.getByTestId("account-live-bilibili").textContent).toContain("Bilibili：登录有效。");
    // Checked by the server before it was stored: nothing to confirm again, nothing to cancel.
    expect(checks(calls)).toEqual([]);
    expect(calls.filter((call) => call.method === "DELETE")).toHaveLength(0);
    expect(calls.filter((call) => call.method === "POST").map((call) => call.path)).toEqual(["/api/platform-accounts/bilibili/host-login"]);
  });

  it("switches from the official page to the QR code, cancelling the window", async () => {
    const { calls } = setup(
      "server",
      allNone(),
      {
        "POST /api/platform-accounts/bilibili/host-login": { body: { attemptId: "h1", expiresAt: Date.now() + 600_000 } },
        "GET /api/platform-accounts/bilibili/host-login/h1": { body: { status: "waiting" } },
        "DELETE /api/platform-accounts/bilibili/host-login/h1": { status: 204 },
        "POST /api/platform-accounts/bilibili/qr": { body: { attemptId: "q1", qrUrl: "https://example.test/qr?token=<placeholder>", expiresAt: Date.now() + 180_000 } },
        "GET /api/platform-accounts/bilibili/qr/q1": { body: { status: "pending" } },
      },
      undefined,
      SAME_MACHINE,
    );
    fireEvent.click(await screen.findByTestId("official-login-bilibili"));
    const dialog = await screen.findByRole("dialog", { name: "在 Bilibili 官网登录" });
    fireEvent.click(within(dialog).getByRole("button", { name: "改用扫码登录" }));
    await screen.findByRole("dialog", { name: "Bilibili 官方登录二维码" });
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(calls.filter((call) => call.method === "DELETE").map((call) => call.path)).toEqual(["/api/platform-accounts/bilibili/host-login/h1"]);
    expect(calls.some((call) => call.method === "POST" && call.path === "/api/platform-accounts/bilibili/qr")).toBe(true);
  });

  it("falls back to the QR code when the server refuses a remote visitor, and refreshes the ways in", async () => {
    let methods = SAME_MACHINE;
    const { calls } = setup(
      "server",
      allNone(),
      {
        "POST /api/platform-accounts/bilibili/host-login": () => {
          methods = METHODS.server;
          return { status: 403, body: { error: { class: "forbidden", code: "forbidden.remote_client", retryDisposition: "never", userMessage: "" } } };
        },
      },
      undefined,
      () => methods,
    );
    fireEvent.click(await screen.findByTestId("official-login-bilibili"));
    const dialog = await screen.findByRole("dialog", { name: "在 Bilibili 官网登录" });
    await waitFor(() => expect(within(dialog).getByRole("status").textContent).toBe("只能在运行 Amber 的这台电脑上打开官网登录窗口"));
    await waitFor(() => expect(lists(calls)).toBe(2));
    expect(within(dialog).getByRole("button", { name: "改用扫码登录" })).toBeTruthy();
    const close = within(dialog).getByTestId("official-login-cancel");
    expect(close.textContent).toBe("关闭");
    fireEvent.click(close);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // Back on the page, bilibili's row now starts the QR login.
    expect(within(row("bilibili")).getByRole("button", { name: "扫码登录" })).toBeTruthy();
    expect(primaryButtons()).toHaveLength(0);
  });

  it("opens the cookie form, with the cursor in it, when the official page opened from the row cannot be used", async () => {
    setup(
      "server",
      allNone(),
      {
        "POST /api/platform-accounts/xiaohongshu/host-login": {
          status: 409,
          body: { error: { class: "conflict", code: "conflict.host_browser_unavailable", retryDisposition: "never", userMessage: "", details: { reason: "no_browser" } } },
        },
      },
      undefined,
      SAME_MACHINE,
    );
    await screen.findByTestId("account-row-xiaohongshu");
    fireEvent.click(xiaohongshuLogin());
    const dialog = await screen.findByRole("dialog", { name: "在小红书官网登录" });
    await waitFor(() => expect(within(dialog).getByRole("status").textContent).toBe("这台电脑上没有找到 Chrome、Chromium 或 Edge"));
    expect(within(dialog).getByTestId("xiaohongshu-login-risk").textContent).toBe(RISK);
    // The panel was closed: the way out opens it, at the cookie form.
    expect(toggle("xiaohongshu").getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(within(dialog).getByRole("button", { name: "导入 cookies" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(within(panel("xiaohongshu")).getByLabelText(COOKIES)));
    expect(within(panel("xiaohongshu")).getByTestId("cookies-disclosure-xiaohongshu").getAttribute("aria-expanded")).toBe("true");
  });
});

describe("PlatformAccountsSection in the desktop client", () => {
  const COOKIE_TEXT = "# Netscape HTTP Cookie File\n.bilibili.com\tTRUE\t/\tTRUE\t0\tSESSDATA\t<placeholder>\n";

  it("logs in to bilibili in the shell's window, hands the cookies straight to the backend and confirms them", async () => {
    fakeShell.desktop = true;
    fakeShell.openBilibiliLogin.mockResolvedValueOnce(null).mockResolvedValueOnce({ cookies: COOKIE_TEXT });
    let stored = false;
    const { calls } = setup("local", () => [stored ? { ...STORED } : NONE("bilibili"), NONE("youtube"), NONE("xiaohongshu")], {
      "PUT /api/platform-accounts/bilibili/cookies": () => {
        stored = true;
        return { body: STORED };
      },
      "POST /api/platform-accounts/bilibili/check": { body: { status: "unknown" } },
    });
    const login = await screen.findByTestId("bilibili-login");
    expect(login.textContent).toBe("登录");
    expect(screen.queryByRole("button", { name: "扫码登录" })).toBeNull();
    // Closing the window first changes nothing.
    fireEvent.click(login);
    await waitFor(() => expect(fakeShell.openBilibiliLogin).toHaveBeenCalledTimes(1));
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
    fireEvent.click(login);
    await waitFor(() => expect(checks(calls)).toEqual(["/api/platform-accounts/bilibili/check"]));
    await waitFor(() => expect(screen.getByTestId("account-bilibili").textContent).toBe("尚未确认"));
    const put = calls.filter((call) => call.method === "PUT");
    expect(put).toHaveLength(1);
    expect(put[0]?.body).toEqual({ value: COOKIE_TEXT });
    expect(put[0]?.path).toBe("/api/platform-accounts/bilibili/cookies");
    expect(document.body.textContent).not.toContain("SESSDATA");
    // A stored login keeps the player session the shell set up.
    expect(fakeShell.clearBilibiliPlayerSession).not.toHaveBeenCalled();
    // The client's bilibili window has no waiting dialog of its own.
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("takes the player session back when the backend does not store the login", async () => {
    fakeShell.desktop = true;
    fakeShell.openBilibiliLogin.mockResolvedValue({ cookies: COOKIE_TEXT });
    fakeShell.clearBilibiliPlayerSession.mockRejectedValueOnce("webview busy").mockResolvedValueOnce(undefined);
    const { calls } = setup("local", allNone(), {
      "PUT /api/platform-accounts/bilibili/cookies": {
        status: 422,
        body: { error: { class: "invalid_request", code: "invalid_request.cookie_format", retryDisposition: "never", userMessage: "" } },
      },
    });
    const login = await screen.findByTestId("bilibili-login");
    fireEvent.click(login);
    // The request error is what the user sees, in the row beside the button, even when clearing the session fails as well.
    const alert = await within(row("bilibili")).findByRole("alert");
    expect(alert.textContent).toContain("请求参数有误");
    expect(fakeShell.clearBilibiliPlayerSession).toHaveBeenCalledTimes(1);
    await waitFor(() => expect((login as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(login);
    await waitFor(() => expect(fakeShell.clearBilibiliPlayerSession).toHaveBeenCalledTimes(2));
    expect(calls.filter((call) => call.method === "PUT")).toHaveLength(2);
  });

  it("clears the player session when the bilibili account is removed, and only then", async () => {
    fakeShell.desktop = true;
    fakeShell.clearBilibiliPlayerSession.mockRejectedValue("webview busy");
    let removed: string[] = [];
    const { calls } = setup("local", () => LOGIN_PLATFORMS.map((platform) => (removed.includes(platform) ? NONE(platform) : VALID(platform))), {
      "DELETE /api/platform-accounts/youtube": () => {
        removed = [...removed, "youtube"];
        return { status: 204 };
      },
      "DELETE /api/platform-accounts/bilibili": () => {
        removed = [...removed, "bilibili"];
        return { status: 204 };
      },
    });
    await screen.findByTestId("account-row-bilibili");
    const removeFrom = async (platform: "bilibili" | "youtube") => {
      const opened = await expand(platform);
      fireEvent.click(within(opened).getByRole("button", { name: "移除登录" }));
      fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "移除登录" }));
      await waitFor(() => expect(screen.getByTestId(`account-${platform}`).textContent).toBe("未登录"));
    };
    await removeFrom("youtube");
    expect(fakeShell.clearBilibiliPlayerSession).not.toHaveBeenCalled();
    await removeFrom("bilibili");
    expect(fakeShell.clearBilibiliPlayerSession).toHaveBeenCalledTimes(1);
    // A failed clear is left to the shell's log; the removal stands without an error.
    expect(calls.filter((call) => call.method === "DELETE").map((call) => call.path)).toEqual(["/api/platform-accounts/youtube", "/api/platform-accounts/bilibili"]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("logs in to Xiaohongshu in the shell's window: the platform confirms the login before it is stored", async () => {
    fakeShell.desktop = true;
    const XHS = "# Netscape HTTP Cookie File\n.xiaohongshu.com\tTRUE\t/\tTRUE\t0\tweb_session\t<placeholder>\n";
    fakeShell.openXiaohongshuLogin.mockResolvedValue({ cookies: XHS });
    fakeShell.closeXiaohongshuLogin.mockResolvedValue(undefined);
    let stored = false;
    const { calls } = setup("local", () => [NONE("bilibili"), NONE("youtube"), stored ? VALID("xiaohongshu") : NONE("xiaohongshu")], {
      "PUT /api/platform-accounts/xiaohongshu/cookies": () => {
        stored = true;
        return { body: VALID("xiaohongshu") };
      },
    });
    // Started from the row's own button, without opening the panel.
    await screen.findByTestId("account-row-xiaohongshu");
    fireEvent.click(await within(row("xiaohongshu")).findByTestId("official-login-xiaohongshu"));
    await waitFor(() => expect(screen.getByTestId("account-xiaohongshu").textContent).toBe("登录有效"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(calls.filter((call) => call.method === "PUT").map((call) => call.body)).toEqual([{ value: XHS, confirm: true }]);
    expect(fakeShell.closeXiaohongshuLogin).toHaveBeenCalledTimes(1);
    expect(checks(calls)).toEqual([]);
    expect(document.body.textContent).not.toContain("web_session");
    await waitFor(() => expect(document.activeElement).toBe(toggle("xiaohongshu")));
  });

  it("reads the YouTube login from the chosen browser, remembers the choice and explains a failure", async () => {
    fakeShell.desktop = true;
    let unavailable = true;
    let stored: Account = NONE("youtube");
    const { calls } = setup("local", () => [NONE("bilibili"), stored, NONE("xiaohongshu")], {
      "GET /api/settings": { body: { ...SETTINGS, platformCookieBrowser: "edge" } },
      "PATCH /api/settings": { body: { ...SETTINGS, updatedAt: 2, platformCookieBrowser: "chrome" } },
      "POST /api/platform-accounts/youtube/import-browser": () => {
        if (unavailable) {
          return {
            status: 422,
            body: { error: { class: "browser_cookies_unavailable", code: "browser_cookies_unavailable", retryDisposition: "never", userMessage: "", action: "login_platform" } },
          };
        }
        stored = VALID("youtube");
        return { body: stored };
      },
      "POST /api/platform-accounts/youtube/check": { body: { status: "valid" } },
    });
    await waitFor(() => expect(toggle("youtube").textContent).toBe("从浏览器读取"));
    const opened = await expand("youtube");
    expect(within(opened).getByTestId("browser-import-notice").textContent).toContain("临时导出该浏览器中所有网站的登录信息");
    const select = within(opened).getByLabelText("浏览器") as HTMLSelectElement;
    expect(document.activeElement).toBe(select);
    expect(select.getAttribute("aria-describedby")).toContain("cookie-browser-description");
    await waitFor(() => expect(select.value).toBe("edge"));
    expect([...select.options].map((option) => option.textContent)).toEqual(["Firefox", "Chrome", "Edge"]);
    expect(within(opened).getByText(/推荐 Firefox/u)).toBeTruthy();
    fireEvent.click(within(opened).getByTestId("browser-import"));
    expect(await within(opened).findByText("无法从浏览器读取登录信息，请完全退出浏览器后重试，或导入 cookies.txt")).toBeTruthy();
    // The cookies.txt import stays available as the fallback, last in the list.
    expect(ways("youtube")).toEqual(["way-browser-youtube", "account-other-ways"]);
    // Reading from the browser is one of several ways in, so it is outlined.
    expect(within(opened).getByTestId("browser-import").className).not.toContain("bg-accent-glow");
    fireEvent.change(select, { target: { value: "chrome" } });
    unavailable = false;
    fireEvent.click(within(opened).getByTestId("browser-import"));
    await waitFor(() => expect(screen.getByTestId("account-youtube").textContent).toBe("登录有效"));
    const reads = calls.filter((call) => call.path === "/api/platform-accounts/youtube/import-browser").map((call) => call.body);
    expect(reads).toEqual([{ browser: "edge" }, { browser: "chrome" }]);
    expect(calls.find((call) => call.method === "PATCH")?.body).toEqual({ platformCookieBrowser: "chrome" });
    expect(screen.queryByText(TRUST)).toBeNull();
  });

  it("defaults to Firefox when no browser was chosen before", async () => {
    fakeShell.desktop = true;
    setup("local", allNone());
    await waitFor(() => expect(toggle("youtube").textContent).toBe("从浏览器读取"));
    const opened = await expand("youtube");
    await waitFor(() => expect((within(opened).getByLabelText("浏览器") as HTMLSelectElement).value).toBe("firefox"));
  });
});

describe("PlatformAccountsSection logging in again", () => {
  type Where = "client" | "sameMachine" | "otherServer";
  type State = "none" | "valid" | "expired" | "unknown";
  const WHERE: Record<Where, { mode: RunMode; methods: PlatformLoginMethodsDto }> = {
    client: { mode: "local", methods: METHODS.local },
    sameMachine: { mode: "server", methods: SAME_MACHINE },
    otherServer: { mode: "server", methods: METHODS.server },
  };
  const ACCOUNT: Record<State, (platform: LoginPlatform) => Account> = { none: NONE, valid: VALID, expired: EXPIRED, unknown: SAVED };

  /** What a row shows: its own button(s) beside the toggle, the toggle's text, and once open, the managed actions and the ways in. */
  interface Expected {
    main?: string;
    toggle: string | null;
    manage: string[] | undefined;
    relogin?: string | undefined;
    ways: string[];
  }

  /** The one button that starts a login at once on each kind of visit, if any (bilibili's main button; 重新登录). */
  const RELOGIN: Record<Where, Record<LoginPlatform, string | undefined>> = {
    client: { bilibili: "bilibili-login", youtube: undefined, xiaohongshu: "official-login-xiaohongshu" },
    sameMachine: { bilibili: "official-login-bilibili", youtube: undefined, xiaohongshu: "official-login-xiaohongshu" },
    otherServer: { bilibili: "qr-login-bilibili", youtube: undefined, xiaohongshu: undefined },
  };
  /**
   * The ways a panel lists, whatever the state: the one-button way is never among them, and
   * neither is bilibili's QR code where its official page or the client's window opens (that page
   * offers its own QR code), so only the browser read and the cookie import remain.
   */
  const WAYS: Record<Where, Record<LoginPlatform, string[]>> = {
    client: { bilibili: ["account-other-ways"], youtube: ["way-browser-youtube", "account-other-ways"], xiaohongshu: ["account-other-ways"] },
    sameMachine: { bilibili: ["account-other-ways"], youtube: ["account-other-ways"], xiaohongshu: ["account-other-ways"] },
    otherServer: { bilibili: ["account-other-ways"], youtube: ["account-other-ways"], xiaohongshu: ["account-other-ways"] },
  };

  function expected(where: Where, state: State, platform: LoginPlatform): Expected {
    const relogin = RELOGIN[where][platform];
    const loggedIn = state === "valid" || state === "unknown";
    const showRelogin = loggedIn && relogin !== undefined;
    const ways = WAYS[where][platform];
    const manage = state === "none" ? undefined : showRelogin ? ["重新检测", "重新登录", "移除登录"] : ["重新检测", "移除登录"];
    // bilibili and Xiaohongshu start their one-button way from the row: a split button whose chevron half is the toggle, unnamed by text.
    if (platform !== "youtube" && relogin !== undefined) {
      if (!loggedIn) return { main: state === "none" ? (relogin === "qr-login-bilibili" ? "扫码登录" : "登录") : "重新登录", toggle: null, manage, ways };
      return { toggle: "管理", manage, relogin, ways };
    }
    const toggle = loggedIn
      ? "管理"
      : state === "expired"
        ? "重新导入"
        : platform === "youtube" && where === "client"
          ? "从浏览器读取"
          : "导入登录信息";
    return { toggle, manage, relogin: showRelogin ? relogin : undefined, ways };
  }

  const CASES = (["client", "sameMachine", "otherServer"] as const).flatMap((where) => (["none", "valid", "expired", "unknown"] as const).map((state) => [where, state] as const));

  it.each(CASES)("offers 重新登录 only where one button can start it, and lists each way once (%s, %s)", async (where, state) => {
    const { mode, methods } = WHERE[where];
    fakeShell.desktop = where === "client";
    const checksAnswer = Object.fromEntries(LOGIN_PLATFORMS.map((platform) => [`POST /api/platform-accounts/${platform}/check`, { body: { status: "unknown" } }]));
    setup(mode, LOGIN_PLATFORMS.map((platform) => ACCOUNT[state](platform)), checksAnswer, undefined, methods);
    await screen.findByTestId("account-row-bilibili");
    // The client is known only once the shell has answered.
    if (where === "client") await waitFor(() => expect(within(row("bilibili")).queryByTestId("bilibili-login") !== null || toggle("bilibili").textContent === "管理").toBe(true));
    for (const platform of LOGIN_PLATFORMS) {
      const want = expected(where, state, platform);
      await waitFor(() => expect(toggle(platform).textContent).toBe(want.toggle ?? ""));
      if (want.main !== undefined) {
        expect(within(row(platform)).getByTestId(RELOGIN[where][platform] ?? "").textContent).toBe(want.main);
        expect(toggle(platform).getAttribute("aria-label")).toBe("更多登录方式");
      }
      const opened = await expand(platform);
      const manage = within(opened).queryByTestId(`account-manage-${platform}`);
      if (want.manage === undefined) {
        expect(manage).toBeNull();
      } else {
        if (manage === null) throw new Error(`no managed actions for ${platform}`);
        expect(within(manage).getAllByRole("button").map((button) => button.textContent)).toEqual(want.manage);
        if (want.relogin !== undefined) expect(within(manage).getByTestId(want.relogin).textContent).toBe("重新登录");
      }
      expect(ways(platform)).toEqual(want.ways);
      // bilibili's QR code is listed nowhere in the panel; on a server that opens no official page it is the row's own button or 重新登录 instead.
      if (platform === "bilibili") {
        expect(within(opened).queryByTestId("way-qr-bilibili")).toBeNull();
        const qrButtons = within(row("bilibili")).queryAllByTestId("qr-login-bilibili");
        expect(qrButtons).toHaveLength(where === "otherServer" ? 1 : 0);
      }
      // Nothing is offered twice in one row.
      const ids = within(row(platform))
        .getAllByRole("button")
        .map((button) => button.getAttribute("data-testid"))
        .filter((id): id is string => id !== null && /-login(-|$)/u.test(id));
      expect(new Set(ids).size).toBe(ids.length);
    }
  });

  it("lays out a logged-in Xiaohongshu like bilibili: notices, then check · log in again · remove, then only the cookie import", async () => {
    setup("server", LOGIN_PLATFORMS.map((platform) => VALID(platform)), {}, undefined, SAME_MACHINE);
    await screen.findByTestId("account-row-xiaohongshu");
    const opened = await expand("xiaohongshu");
    const trust = within(opened).getByTestId("cookies-trust-hint");
    const risk = within(opened).getByTestId("xiaohongshu-import-risk");
    expect(risk.textContent).toBe(RISK);
    for (const button of within(opened).getAllByRole("button")) {
      expect(follows(trust, button)).toBe(true);
      expect(follows(risk, button)).toBe(true);
    }
    const manage = within(opened).getByTestId("account-manage-xiaohongshu");
    expect(within(manage).getAllByRole("button").map((button) => button.textContent)).toEqual(["重新检测", "重新登录", "移除登录"]);
    const relogin = within(manage).getByTestId("official-login-xiaohongshu");
    expect(looksOutlined(relogin)).toBe(true);
    // Like bilibili's, it starts the row's own way, which the dialog it opens prefaces with the risk.
    expect(relogin.getAttribute("aria-describedby")).toBeNull();
    const list = within(opened).getByRole("list", { name: "登录方式" });
    expect(follows(manage, list)).toBe(true);
    expect(list.parentElement?.className).toContain("border-t");
    expect(ways("xiaohongshu")).toEqual(["account-other-ways"]);
    expect(within(opened).queryByTestId("way-official-xiaohongshu")).toBeNull();
    expect(within(opened).getByTestId("cookies-disclosure-xiaohongshu").getAttribute("aria-describedby")).toBeNull();
    expect(openCookies(opened, "xiaohongshu").getAttribute("aria-describedby")).toContain("cookies-xiaohongshu-risk");

    // The same structure as bilibili's managed panel.
    const bilibili = await expand("bilibili");
    const bilibiliManage = within(bilibili).getByTestId("account-manage-bilibili");
    expect(within(bilibiliManage).getAllByRole("button").map((button) => button.textContent)).toEqual(["重新检测", "重新登录", "移除登录"]);
    expect(within(bilibiliManage).getByTestId("official-login-bilibili").getAttribute("aria-describedby")).toBeNull();
    expect(ways("bilibili")).toEqual(["account-other-ways"]);
    expect(within(bilibili).getByRole("list", { name: "登录方式" }).parentElement?.className).toBe(list.parentElement?.className);
    expect(bilibiliManage.parentElement?.className).toBe(manage.parentElement?.className);
  });

  it("opens Xiaohongshu's official page from 重新登录, and gives focus back to it when the dialog is closed", async () => {
    const { calls } = setup(
      "server",
      [NONE("bilibili"), NONE("youtube"), VALID("xiaohongshu")],
      {
        "POST /api/platform-accounts/xiaohongshu/host-login": { body: { attemptId: "x1", expiresAt: Date.now() + 600_000 } },
        "GET /api/platform-accounts/xiaohongshu/host-login/x1": { body: { status: "waiting" } },
        "DELETE /api/platform-accounts/xiaohongshu/host-login/x1": { status: 204 },
      },
      undefined,
      SAME_MACHINE,
    );
    await screen.findByTestId("account-row-xiaohongshu");
    const opened = await expand("xiaohongshu");
    const relogin = within(within(opened).getByTestId("account-manage-xiaohongshu")).getByRole("button", { name: "重新登录" });
    relogin.focus();
    fireEvent.click(relogin);
    const dialog = await screen.findByRole("dialog", { name: "在小红书官网登录" });
    await waitFor(() => expect(within(dialog).getByRole("status").textContent).toBe("正在等待登录…"));
    expect(within(dialog).getByTestId("xiaohongshu-login-risk").textContent).toBe(RISK);
    expect(calls.filter((call) => call.method === "POST").map((call) => call.path)).toEqual(["/api/platform-accounts/xiaohongshu/host-login"]);
    fireEvent.click(within(dialog).getByTestId("official-login-cancel"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(relogin));
    expect(calls.filter((call) => call.method === "DELETE").map((call) => call.path)).toEqual(["/api/platform-accounts/xiaohongshu/host-login/x1"]);
    // Cancelling leaves the login and the panel as they were.
    expect(toggle("xiaohongshu").getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("account-xiaohongshu").textContent).toBe("登录有效");
  });

  it("logs in to Xiaohongshu again in the client's window, the same as from its row", async () => {
    fakeShell.desktop = true;
    const XHS = "# Netscape HTTP Cookie File\n.xiaohongshu.com\tTRUE\t/\tTRUE\t0\tweb_session\t<placeholder>\n";
    fakeShell.openXiaohongshuLogin.mockResolvedValue({ cookies: XHS });
    fakeShell.closeXiaohongshuLogin.mockResolvedValue(undefined);
    const { calls } = setup("local", [NONE("bilibili"), NONE("youtube"), VALID("xiaohongshu")], {
      "PUT /api/platform-accounts/xiaohongshu/cookies": { body: VALID("xiaohongshu") },
    });
    await screen.findByTestId("account-row-xiaohongshu");
    const opened = await expand("xiaohongshu");
    await waitFor(() => expect(within(opened).getByTestId("account-manage-xiaohongshu").textContent).toContain("重新登录"));
    expect(ways("xiaohongshu")).toEqual(["account-other-ways"]);
    expect(screen.queryByTestId("cookies-trust-hint")).toBeNull();
    const relogin = within(opened).getByTestId("official-login-xiaohongshu");
    expect(relogin.getAttribute("aria-describedby")).toBeNull();
    fireEvent.click(relogin);
    await waitFor(() => expect(calls.filter((call) => call.method === "PUT").map((call) => call.body)).toEqual([{ value: XHS, confirm: true }]));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // Stored: the panel closes and focus goes back to the row's toggle, as for bilibili.
    await waitFor(() => expect(document.activeElement).toBe(toggle("xiaohongshu")));
    expect(toggle("xiaohongshu").getAttribute("aria-expanded")).toBe("false");
    expect(fakeShell.openXiaohongshuLogin).toHaveBeenCalledTimes(1);
  });

  it("keeps the managed buttons where they are while a login is being checked", async () => {
    const { calls } = setup("server", [NONE("bilibili"), NONE("youtube"), SAVED("xiaohongshu")], { "POST /api/platform-accounts/xiaohongshu/check": { body: { status: "valid" } } }, undefined, SAME_MACHINE);
    const { release } = holdChecks();
    await screen.findByTestId("account-row-xiaohongshu");
    expect(screen.getByTestId("account-xiaohongshu").textContent).toBe("正在确认…");
    const opened = await expand("xiaohongshu");
    const manage = within(opened).getByTestId("account-manage-xiaohongshu");
    const during = within(manage).getAllByRole("button");
    expect(during.map((button) => button.textContent)).toEqual(["重新检测", "重新登录", "移除登录"]);
    expect(ways("xiaohongshu")).toEqual(["account-other-ways"]);
    release();
    await waitFor(() => expect(checks(calls)).toEqual(["/api/platform-accounts/xiaohongshu/check"]));
    await waitFor(() => expect(screen.getByTestId("account-xiaohongshu").textContent).not.toBe("正在确认…"));
    const after = within(manage).getAllByRole("button");
    expect(after.map((button) => button.textContent)).toEqual(["重新检测", "重新登录", "移除登录"]);
    // The same elements: nothing was taken out and put back while checking.
    expect(after[1]).toBe(during[1]);
    expect(after[2]).toBe(during[2]);
    expect(ways("xiaohongshu")).toEqual(["account-other-ways"]);
  });
});
