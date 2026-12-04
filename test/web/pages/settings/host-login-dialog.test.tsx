import { act, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HOST_BROWSER_LOGIN_POLL_MS } from "../../../../src/shared/defaults.ts";
import { HOST_BROWSER_UNAVAILABLE_REASONS } from "../../../../src/shared/enums.ts";
import { usePlatformAccounts } from "../../../../src/web/api/queries.ts";
import { useOfficialLogin, type OfficialLoginOptions } from "../../../../src/web/pages/settings/host-login-dialog.tsx";
import { fakeShell } from "../../../fixtures/web/desktop-bridge.ts";
import { mockApi, renderApp, type RecordedCall } from "../../../fixtures/web/render.tsx";

vi.mock("../../../../src/web/desktop/bridge.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ...(await import("../../../fixtures/web/desktop-bridge.ts")).fakeBridge,
}));

/** The desktop shell's Xiaohongshu login window. */
const shell = {
  open: fakeShell.openXiaohongshuLogin,
  wait: fakeShell.waitXiaohongshuLogin,
  close: fakeShell.closeXiaohongshuLogin,
};

const TRUST = "Amber 不会看到你的账号密码，只保存登录后的凭证，可以随时移除。";
const NOTE = "登录成功后窗口会自动关闭；也可以登录完成后直接关掉它。";
const LIST = { body: { accounts: [], methods: { hostLogin: ["bilibili", "xiaohongshu"], browserCookies: [], qrLogin: ["bilibili"] } } };
const ATTEMPT = (id = "h1") => ({ body: { attemptId: id, expiresAt: Date.now() + 600_000 } });
const BILIBILI_HOST = "/api/platform-accounts/bilibili/host-login";
const XHS_COOKIES = "# Netscape HTTP Cookie File\n.xiaohongshu.com\tTRUE\t/\tTRUE\t0\tweb_session\t<placeholder>\n";

const conflict = (code: string, details?: Record<string, unknown>) => ({
  status: 409,
  body: { error: { class: "conflict", code, retryDisposition: "never", userMessage: "", ...(details === undefined ? {} : { details }) } },
});

type Callbacks = Pick<OfficialLoginOptions, "onStored" | "onSettled" | "onUseCookies" | "notice"> & { onUseQr?: () => void };

/** The login with a button that starts it; the account list is mounted so a refresh can be counted. */
function Harness(props: Callbacks & { platform: OfficialLoginOptions["platform"]; via: OfficialLoginOptions["via"] }) {
  const login = useOfficialLogin({ ...props, onUseQr: props.onUseQr });
  usePlatformAccounts();
  return (
    <>
      <button type="button" onClick={login.start} data-testid="start">
        start
      </button>
      {login.dialog}
    </>
  );
}

function callbacks(overrides: Partial<Callbacks> = {}): Callbacks {
  return {
    onStored: vi.fn(async () => undefined),
    onSettled: vi.fn(),
    onUseCookies: vi.fn(),
    ...overrides,
  };
}

function render(props: Callbacks & { platform?: "bilibili" | "xiaohongshu"; via?: "host" | "desktop" }) {
  const result = renderApp(<Harness {...props} platform={props.platform ?? "bilibili"} via={props.via ?? "host"} />, { mode: props.via === "desktop" ? "local" : "server" });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  return result;
}

/** Advances the faked clock and lets React and the mocked fetch settle. */
async function tick(ms: number): Promise<void> {
  await act(() => vi.advanceTimersByTimeAsync(ms));
}

const deletes = (calls: RecordedCall[]) => calls.filter((call) => call.method === "DELETE").map((call) => call.path);
const polls = (calls: RecordedCall[], id = "h1") => calls.filter((call) => call.method === "GET" && call.path === `${BILIBILI_HOST}/${id}`).length;
const dialog = () => screen.getByRole("dialog");
const follows = (first: Element, second: Element) => (first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
const status = () => within(dialog()).getByRole("status");

async function start(): Promise<HTMLElement> {
  const button = screen.getByTestId("start");
  button.focus();
  fireEvent.click(button);
  await tick(0);
  return dialog();
}

afterEach(() => {
  vi.useRealTimers();
});

describe("official login dialog on a server's own machine", () => {
  it("names the site with a lock, says what to do and waits, asking at the polling interval", async () => {
    const { calls } = mockApi({ "GET /api/platform-accounts": LIST, [`POST ${BILIBILI_HOST}`]: ATTEMPT(), [`GET ${BILIBILI_HOST}/h1`]: { body: { status: "waiting" } } });
    render(callbacks());
    const opened = await start();
    expect(within(opened).getByRole("heading", { name: "在 Bilibili 官网登录" })).toBeTruthy();
    expect(opened.querySelector("h2 svg[data-platform-icon]")?.getAttribute("aria-hidden")).toBe("true");
    const site = within(opened).getByTestId("official-login-site");
    expect(site.textContent).toContain("passport.bilibili.com");
    expect(site.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    expect(opened.textContent).toContain("已在新窗口打开 Bilibili 官网登录页，用你习惯的方式登录即可。");
    expect(status().textContent).toBe("正在等待登录…");
    expect(opened.textContent).toContain(NOTE);
    expect(within(opened).getByTestId("login-trust").textContent).toBe(TRUST);
    expect(opened.textContent).not.toMatch(/绝对安全|官方合作/u);
    expect(within(opened).getByTestId("official-login-cancel").textContent).toBe("取消");
    // Focus is in the dialog.
    expect(opened.contains(document.activeElement)).toBe(true);
    expect(calls.filter((call) => call.method === "POST").map((call) => call.path)).toEqual([BILIBILI_HOST]);

    expect(polls(calls)).toBe(0);
    await tick(HOST_BROWSER_LOGIN_POLL_MS - 1);
    expect(polls(calls)).toBe(0);
    await tick(1);
    expect(polls(calls)).toBe(1);
    await tick(HOST_BROWSER_LOGIN_POLL_MS);
    expect(polls(calls)).toBe(2);
  });

  it("says it is checking, and closes only once the stored login is on the page", async () => {
    const statuses = ["checking", "confirmed"];
    let finishRefresh: () => void = () => undefined;
    const done = callbacks({
      onStored: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishRefresh = resolve;
          }),
      ),
    });
    const { calls } = mockApi({
      "GET /api/platform-accounts": LIST,
      [`POST ${BILIBILI_HOST}`]: ATTEMPT(),
      [`GET ${BILIBILI_HOST}/h1`]: () => ({ body: { status: statuses.shift() ?? "confirmed" } }),
    });
    render(done);
    await start();
    await tick(HOST_BROWSER_LOGIN_POLL_MS);
    expect(status().textContent).toBe("正在向 Bilibili 确认登录…");
    expect(within(dialog()).getByTestId("official-login-status").getAttribute("data-look")).toBe("progress");
    await tick(HOST_BROWSER_LOGIN_POLL_MS);
    // Stored by the server; the dialog waits for the page to show it.
    expect(status().textContent).toBe("登录成功，正在保存…");
    expect(within(dialog()).getByTestId("official-login-status").getAttribute("data-look")).toBe("done");
    expect(done.onStored).toHaveBeenCalledTimes(1);
    await tick(HOST_BROWSER_LOGIN_POLL_MS * 3);
    expect(screen.queryByRole("dialog")).not.toBeNull();
    expect(polls(calls)).toBe(2);
    finishRefresh();
    await tick(0);
    expect(screen.queryByRole("dialog")).toBeNull();
    await tick(0);
    expect(done.onSettled).toHaveBeenCalledTimes(1);
    // Focus is back on the button that opened it.
    expect(document.activeElement).toBe(screen.getByTestId("start"));
    // A confirmed attempt has ended on the server: nothing to cancel.
    expect(deletes(calls)).toEqual([]);
  });

  it.each([
    ["the cancel button", () => fireEvent.click(within(dialog()).getByTestId("official-login-cancel"))],
    ["the close button", () => fireEvent.click(within(dialog()).getByRole("button", { name: "关闭" }))],
    ["Escape", () => fireEvent.keyDown(dialog(), { key: "Escape" })],
  ])("cancels the attempt when closed with %s, and stops asking", async (_how, close) => {
    const { calls } = mockApi({
      "GET /api/platform-accounts": LIST,
      [`POST ${BILIBILI_HOST}`]: ATTEMPT(),
      [`GET ${BILIBILI_HOST}/h1`]: { body: { status: "waiting" } },
      [`DELETE ${BILIBILI_HOST}/h1`]: { status: 204 },
    });
    const done = callbacks();
    render(done);
    await start();
    await tick(HOST_BROWSER_LOGIN_POLL_MS);
    close();
    await tick(0);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(deletes(calls)).toEqual([`${BILIBILI_HOST}/h1`]);
    expect(document.activeElement).toBe(screen.getByTestId("start"));
    await tick(HOST_BROWSER_LOGIN_POLL_MS * 3);
    expect(polls(calls)).toBe(1);
    expect(done.onStored).not.toHaveBeenCalled();
  });

  it("cancels the attempt when the page goes away", async () => {
    const { calls } = mockApi({ "GET /api/platform-accounts": LIST, [`POST ${BILIBILI_HOST}`]: ATTEMPT(), [`DELETE ${BILIBILI_HOST}/h1`]: { status: 204 } });
    const { unmount } = render(callbacks());
    await start();
    unmount();
    await tick(0);
    expect(deletes(calls)).toEqual([`${BILIBILI_HOST}/h1`]);
  });

  it("cancels an attempt the server starts only after the page went away", async () => {
    let answer: () => void = () => undefined;
    const { calls } = mockApi({ "GET /api/platform-accounts": LIST, [`DELETE ${BILIBILI_HOST}/h1`]: { status: 204 } });
    // The start is held until the page has gone, as a browser launch takes a moment.
    const routed = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      if (String(input) === BILIBILI_HOST && init?.method === "POST") {
        await new Promise<void>((resolve) => {
          answer = resolve;
        });
        return new Response(JSON.stringify(ATTEMPT().body), { status: 200, headers: { "content-type": "application/json" } });
      }
      return routed(input, init);
    });
    const { unmount } = render(callbacks());
    await start();
    unmount();
    await tick(0);
    expect(deletes(calls)).toEqual([]);
    answer();
    await tick(0);
    expect(deletes(calls)).toEqual([`${BILIBILI_HOST}/h1`]);
    await tick(HOST_BROWSER_LOGIN_POLL_MS * 2);
    expect(polls(calls)).toBe(0);
  });

  it.each([
    ["closed", "登录窗口已关闭，没有完成登录", "重新打开"],
    ["expired", "等了太久没有完成登录，登录窗口已关闭", "重新打开"],
    ["cancelled", "这次登录已取消", "重新打开"],
  ])("ends as %s in its own words, with a way to open the page again", async (ending, words, again) => {
    let attempts = 0;
    const { calls } = mockApi({
      "GET /api/platform-accounts": LIST,
      [`POST ${BILIBILI_HOST}`]: () => {
        attempts += 1;
        return ATTEMPT(`h${attempts}`);
      },
      [`GET ${BILIBILI_HOST}/h1`]: { body: { status: ending } },
      [`GET ${BILIBILI_HOST}/h2`]: { body: { status: "waiting" } },
    });
    const done = callbacks();
    render(done);
    await start();
    await tick(HOST_BROWSER_LOGIN_POLL_MS);
    expect(status().textContent).toBe(words);
    expect(within(dialog()).getByTestId("official-login-status").getAttribute("data-look")).toBe("ended");
    expect(within(dialog()).getByTestId("official-login-cancel").textContent).toBe("关闭");
    // Nothing runs any more: not asked again, nothing to cancel.
    await tick(HOST_BROWSER_LOGIN_POLL_MS * 2);
    expect(polls(calls)).toBe(1);
    fireEvent.click(within(dialog()).getByRole("button", { name: again }));
    await tick(0);
    expect(status().textContent).toBe("正在等待登录…");
    await tick(HOST_BROWSER_LOGIN_POLL_MS);
    expect(polls(calls, "h2")).toBe(1);
    expect(deletes(calls)).toEqual([]);
    // The other ways stay one click away.
    fireEvent.click(within(dialog()).getByTestId("official-login-cancel"));
    await tick(0);
    expect(deletes(calls)).toEqual([`${BILIBILI_HOST}/h2`]);
  });

  it("treats an attempt the server forgot as cancelled", async () => {
    mockApi({ "GET /api/platform-accounts": LIST, [`POST ${BILIBILI_HOST}`]: ATTEMPT() });
    render(callbacks());
    await start();
    await tick(HOST_BROWSER_LOGIN_POLL_MS);
    expect(status().textContent).toBe("这次登录已取消");
  });

  const REASONS: Record<(typeof HOST_BROWSER_UNAVAILABLE_REASONS)[number], string> = {
    no_browser: "这台电脑上没有找到 Chrome、Chromium 或 Edge",
    no_display: "没有可用的图形桌面，无法打开浏览器窗口",
    unsupported_os: "当前系统暂不支持打开官网登录窗口",
    launch_failed: "浏览器启动后立即退出了",
  };

  it.each(HOST_BROWSER_UNAVAILABLE_REASONS)("says why the browser could not be used (%s) and offers the QR code or cookies", async (reason) => {
    const { calls } = mockApi({ "GET /api/platform-accounts": LIST, [`POST ${BILIBILI_HOST}`]: conflict("conflict.host_browser_unavailable", { reason }) });
    const done = callbacks({ onUseQr: vi.fn() });
    render(done);
    await start();
    expect(status().textContent).toBe(REASONS[reason]);
    expect(within(dialog()).getByTestId("official-login-status").getAttribute("data-look")).toBe("problem");
    expect(dialog().textContent).toContain("可以改用扫码登录，或导入 cookies");
    expect(within(dialog()).queryByRole("button", { name: "重试" }) !== null).toBe(reason === "launch_failed");
    fireEvent.click(within(dialog()).getByRole("button", { name: "改用扫码登录" }));
    await tick(0);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(done.onUseQr).toHaveBeenCalledTimes(1);
    // Nothing was started, so nothing is cancelled.
    expect(deletes(calls)).toEqual([]);
  });

  it("says a browser that failed after starting failed, and offers cookies where there is no QR code", async () => {
    mockApi({
      "GET /api/platform-accounts": LIST,
      "POST /api/platform-accounts/xiaohongshu/host-login": ATTEMPT(),
      "GET /api/platform-accounts/xiaohongshu/host-login/h1": { body: { status: "failed", reason: "no_display" } },
    });
    const done = callbacks();
    render({ ...done, platform: "xiaohongshu" });
    const opened = await start();
    expect(within(opened).getByTestId("official-login-site").textContent).toContain("www.xiaohongshu.com");
    expect(opened.textContent).toContain("已在新窗口打开小红书官网登录页");
    await tick(HOST_BROWSER_LOGIN_POLL_MS);
    expect(status().textContent).toBe(REASONS.no_display);
    expect(dialog().textContent).toContain("可以改用导入 cookies");
    expect(within(dialog()).queryByRole("button", { name: "改用扫码登录" })).toBeNull();
    fireEvent.click(within(dialog()).getByRole("button", { name: "导入 cookies" }));
    await tick(0);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(done.onUseCookies).toHaveBeenCalledTimes(1);
  });

  it("says another login window is open, and tries again when asked", async () => {
    let busy = true;
    const { calls } = mockApi({
      "GET /api/platform-accounts": LIST,
      [`POST ${BILIBILI_HOST}`]: () => (busy ? conflict("conflict.host_browser_busy") : ATTEMPT()),
    });
    render(callbacks());
    await start();
    expect(status().textContent).toBe("已经有一个官网登录窗口开着");
    expect(dialog().textContent).toContain("先在那个窗口完成登录或把它关掉，再重试");
    busy = false;
    fireEvent.click(within(dialog()).getByRole("button", { name: "重试" }));
    await tick(0);
    expect(status().textContent).toBe("正在等待登录…");
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(2);
  });

  it("tells a remote visitor the page only opens on the server's machine, and reads the ways in again", async () => {
    const { calls } = mockApi({
      "GET /api/platform-accounts": LIST,
      [`POST ${BILIBILI_HOST}`]: { status: 403, body: { error: { class: "forbidden", code: "forbidden.remote_client", retryDisposition: "never", userMessage: "" } } },
    });
    render(callbacks({ onUseQr: vi.fn() }));
    await tick(0);
    const before = calls.filter((call) => call.path === "/api/platform-accounts").length;
    await start();
    expect(status().textContent).toBe("只能在运行 Amber 的这台电脑上打开官网登录窗口");
    await tick(0);
    expect(calls.filter((call) => call.path === "/api/platform-accounts").length).toBe(before + 1);
    expect(within(dialog()).getByRole("button", { name: "改用扫码登录" })).toBeTruthy();
    expect(within(dialog()).getByRole("button", { name: "导入 cookies" })).toBeTruthy();
  });

  it("switches to the QR code from the footer, cancelling the window first", async () => {
    const { calls } = mockApi({
      "GET /api/platform-accounts": LIST,
      [`POST ${BILIBILI_HOST}`]: ATTEMPT(),
      [`GET ${BILIBILI_HOST}/h1`]: { body: { status: "waiting" } },
      [`DELETE ${BILIBILI_HOST}/h1`]: { status: 204 },
    });
    const done = callbacks({ onUseQr: vi.fn() });
    render(done);
    await start();
    fireEvent.click(within(dialog()).getByTestId("official-login-use-qr"));
    await tick(0);
    expect(deletes(calls)).toEqual([`${BILIBILI_HOST}/h1`]);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(done.onUseQr).toHaveBeenCalledTimes(1);
  });

  it("offers no QR code where the platform has none", async () => {
    mockApi({ "GET /api/platform-accounts": LIST, "POST /api/platform-accounts/xiaohongshu/host-login": ATTEMPT() });
    render({ ...callbacks(), platform: "xiaohongshu" });
    await start();
    expect(within(dialog()).queryByTestId("official-login-use-qr")).toBeNull();
  });

  it("shows the notice it is given first in the dialog, through every phase, and none when not given", async () => {
    mockApi({
      "GET /api/platform-accounts": LIST,
      "POST /api/platform-accounts/xiaohongshu/host-login": ATTEMPT(),
      "GET /api/platform-accounts/xiaohongshu/host-login/h1": { body: { status: "failed", reason: "launch_failed" } },
    });
    render({ ...callbacks(), platform: "xiaohongshu", notice: <p data-testid="login-notice">notice</p> });
    const opened = await start();
    const notice = within(opened).getByTestId("login-notice");
    // First in the body: read before what the attempt is doing.
    expect(notice.parentElement?.firstElementChild).toBe(notice);
    expect(follows(notice, status())).toBe(true);
    expect(status().textContent).toBe("正在等待登录…");
    await tick(HOST_BROWSER_LOGIN_POLL_MS);
    expect(within(dialog()).getByTestId("official-login-status").getAttribute("data-look")).not.toBe("progress");
    expect(within(dialog()).getByTestId("login-notice")).toBe(notice);
  });

  it("adds nothing above the attempt's state without a notice", async () => {
    mockApi({ "GET /api/platform-accounts": LIST, [`POST ${BILIBILI_HOST}`]: ATTEMPT(), [`GET ${BILIBILI_HOST}/h1`]: { body: { status: "waiting" } } });
    render(callbacks());
    const opened = await start();
    const body = opened.querySelector("[data-phase]") as HTMLElement;
    expect(body.firstElementChild?.tagName).toBe("P");
    expect(body.firstElementChild?.textContent).toBe("已在新窗口打开 Bilibili 官网登录页，用你习惯的方式登录即可。");
  });
});

describe("official login dialog in the desktop client", () => {
  const XHS_PUT = "/api/platform-accounts/xiaohongshu/cookies";
  const STORED = { body: { platform: "xiaohongshu", credentialStatus: "configured", hasCredential: true, status: "valid", checkedAt: 1 } };

  it("hands a candidate login to the server to confirm, then closes the window and the dialog", async () => {
    shell.open.mockResolvedValue({ cookies: XHS_COOKIES });
    shell.close.mockResolvedValue(undefined);
    const { calls } = mockApi({ "GET /api/platform-accounts": LIST, [`PUT ${XHS_PUT}`]: STORED });
    const done = callbacks();
    render({ ...done, platform: "xiaohongshu", via: "desktop" });
    fireEvent.click(screen.getByTestId("start"));
    await tick(0);
    await tick(0);
    expect(calls.filter((call) => call.method === "PUT").map((call) => call.body)).toEqual([{ value: XHS_COOKIES, confirm: true }]);
    expect(shell.close).toHaveBeenCalledTimes(1);
    expect(done.onStored).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
    // The client's window has no host attempt behind it.
    expect(calls.some((call) => call.path.includes("host-login"))).toBe(false);
    expect(document.body.textContent).not.toContain("web_session");
  });

  it("keeps waiting when the platform does not confirm a candidate, and stores the next one", async () => {
    let gate: (value: { cookies: string } | null) => void = () => undefined;
    shell.open.mockResolvedValue({ cookies: XHS_COOKIES });
    shell.wait.mockImplementation(
      () =>
        new Promise((resolve) => {
          gate = resolve;
        }),
    );
    shell.close.mockResolvedValue(undefined);
    let confirmed = false;
    const { calls } = mockApi({ "GET /api/platform-accounts": LIST, [`PUT ${XHS_PUT}`]: () => (confirmed ? STORED : conflict("conflict.login_not_confirmed")) });
    const done = callbacks();
    render({ ...done, platform: "xiaohongshu", via: "desktop" });
    await start();
    await tick(0);
    expect(status().textContent).toBe("正在等待登录…");
    expect(within(dialog()).getByTestId("official-login-unconfirmed").textContent).toBe("小红书还没有确认这次登录，请在登录窗口里完成登录");
    expect(shell.wait).toHaveBeenCalledTimes(1);
    expect(shell.close).not.toHaveBeenCalled();
    expect(done.onStored).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain("web_session");
    confirmed = true;
    gate({ cookies: XHS_COOKIES });
    await tick(0);
    await tick(0);
    expect(calls.filter((call) => call.method === "PUT")).toHaveLength(2);
    expect(shell.close).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("says the window was closed without a login when the user closes it", async () => {
    shell.open.mockResolvedValue(null);
    const { calls } = mockApi({ "GET /api/platform-accounts": LIST });
    render({ ...callbacks(), platform: "xiaohongshu", via: "desktop" });
    await start();
    await tick(0);
    expect(status().textContent).toBe("登录窗口已关闭，没有完成登录");
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
    expect(shell.close).not.toHaveBeenCalled();
    shell.open.mockReturnValue(new Promise(() => undefined));
    fireEvent.click(within(dialog()).getByRole("button", { name: "重新打开" }));
    await tick(0);
    expect(shell.open).toHaveBeenCalledTimes(2);
    expect(status().textContent).toBe("正在等待登录…");
  });

  it("closes the window when the dialog is cancelled, and ignores what the window says afterwards", async () => {
    let gate: (value: { cookies: string } | null) => void = () => undefined;
    shell.open.mockImplementation(
      () =>
        new Promise((resolve) => {
          gate = resolve;
        }),
    );
    shell.close.mockResolvedValue(undefined);
    const { calls } = mockApi({ "GET /api/platform-accounts": LIST });
    render({ ...callbacks(), platform: "xiaohongshu", via: "desktop" });
    await start();
    fireEvent.click(within(dialog()).getByTestId("official-login-cancel"));
    await tick(0);
    expect(shell.close).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
    gate({ cookies: XHS_COOKIES });
    await tick(0);
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("closes the window when the page goes away while it is open, and never hands over a late login", async () => {
    let gate: (value: { cookies: string } | null) => void = () => undefined;
    shell.open.mockImplementation(
      () =>
        new Promise((resolve) => {
          gate = resolve;
        }),
    );
    shell.close.mockResolvedValue(undefined);
    const { calls } = mockApi({ "GET /api/platform-accounts": LIST });
    const { unmount } = render({ ...callbacks(), platform: "xiaohongshu", via: "desktop" });
    await start();
    unmount();
    await tick(0);
    expect(shell.close).toHaveBeenCalledTimes(1);
    gate({ cookies: XHS_COOKIES });
    await tick(0);
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
    expect(shell.close).toHaveBeenCalledTimes(1);
  });

  it("closes the window and says so when the server refuses the login for another reason", async () => {
    shell.open.mockResolvedValue({ cookies: XHS_COOKIES });
    shell.close.mockResolvedValue(undefined);
    mockApi({
      "GET /api/platform-accounts": LIST,
      [`PUT ${XHS_PUT}`]: { status: 422, body: { error: { class: "invalid_request", code: "invalid_request.cookie_format", retryDisposition: "never", userMessage: "" } } },
    });
    render({ ...callbacks(), platform: "xiaohongshu", via: "desktop" });
    await start();
    await tick(0);
    expect(status().textContent).toBe("没能打开登录窗口");
    expect(within(dialog()).getByRole("alert").textContent).toContain("请求参数有误");
    expect(shell.close).toHaveBeenCalledTimes(1);
  });
});
