import { act, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NETWORK_STATUS_REFRESH_MS, NETWORK_STATUS_REFRESH_SERVER_MS } from "../../../src/shared/defaults.ts";
import type { NetworkStatusDto } from "../../../src/shared/dto/network.ts";
import type { RunMode } from "../../../src/shared/enums.ts";
import { useNetworkStatus } from "../../../src/web/api/network-status.ts";
import { SidebarNetwork } from "../../../src/web/shell/sidebar-network.tsx";
import { mockApi, renderApp } from "../../fixtures/web/render.tsx";

const PROXY = "127.0.0.1:7890";
const NOW = Date.UTC(2026, 11, 4, 8, 0, 0);
const STATUS_PATH = "/api/network/status";

afterEach(() => {
  vi.useRealTimers();
  Reflect.deleteProperty(document, "visibilityState");
});

function reads(calls: ReadonlyArray<{ path: string }>): number {
  return calls.filter((call) => call.path === STATUS_PATH).length;
}

async function lineFor(status: NetworkStatusDto, options: { mode?: RunMode; collapsed?: boolean } = {}): Promise<HTMLElement> {
  mockApi({ [`GET ${STATUS_PATH}`]: { body: status } });
  renderApp(<SidebarNetwork collapsed={options.collapsed === true} />, { mode: options.mode ?? "local" });
  return screen.findByTestId("sidebar-network-status");
}

/** A failing status read: the server error every reader sees when the endpoint is down. */
const READ_FAILS = { status: 500, body: { error: { class: "internal", code: "internal", retryDisposition: "never", userMessage: "" } } };

function noSuccessColour(line: HTMLElement): void {
  const classes = [line, ...line.querySelectorAll("*")].map((element) => element.getAttribute("class") ?? "").join(" ");
  expect(classes).not.toMatch(/\b(text|bg|fill|stroke)-ok\b/u);
}

describe("SidebarNetwork compact line", () => {
  it.each<[string, NetworkStatusDto, RunMode, string, string]>([
    ["the system proxy, one address for both protocols", { source: "system", state: "manual", proxy: { http: PROXY, https: PROXY } }, "local", `代理 ${PROXY}`, `系统代理 · ${PROXY}`],
    [
      "the system proxy with a PAC script it ignores",
      { source: "system", state: "manual", proxy: { http: PROXY, https: PROXY }, pacIgnored: true },
      "local",
      `代理 ${PROXY}`,
      `系统代理 · ${PROXY}（已忽略 PAC）`,
    ],
    ["the system proxy for HTTP only", { source: "system", state: "manual", proxy: { http: PROXY } }, "local", `代理 ${PROXY} · 仅 HTTP`, `系统代理（仅 HTTP）· ${PROXY}`],
    ["the system proxy for HTTPS only", { source: "system", state: "manual", proxy: { https: PROXY } }, "local", `代理 ${PROXY} · 仅 HTTPS`, `系统代理（仅 HTTPS）· ${PROXY}`],
    [
      "different addresses per protocol",
      { source: "system", state: "manual", proxy: { http: PROXY, https: "127.0.0.1:7891" } },
      "local",
      "代理 · 2 个地址",
      `系统代理 · HTTP ${PROXY}，HTTPS 127.0.0.1:7891`,
    ],
    ["no system proxy", { source: "system", state: "off" }, "local", "直连", "直连（系统代理未开启）"],
    ["a proxy configured on the server, named by the address an administrator is given", { source: "env", state: "manual", proxy: { http: PROXY, https: PROXY } }, "server", `网关 ${PROXY}`, `经网关 · ${PROXY}`],
    ["a server proxy for HTTP only", { source: "env", state: "manual", proxy: { http: PROXY } }, "server", `网关 ${PROXY} · 仅 HTTP`, `经网关（仅 HTTP）· ${PROXY}`],
    ["a proxy configured on the server, its address withheld from an ordinary user", { source: "env", state: "manual" }, "server", "已配置网关", "已配置网关"],
    ["a server going direct", { source: "env", state: "off" }, "server", "直连", "直连"],
  ])("shows %s quietly, beside a neutral route icon", async (_name, status, mode, compact, sentence) => {
    const line = await lineFor(status, { mode });
    expect(line.textContent).toBe(compact);
    expect(line.dataset["tone"]).toBe("plain");
    expect(line.className).toContain("text-muted");
    expect(line.querySelector("[data-mark]")?.getAttribute("data-mark")).toBe(status.state === "off" ? "direct" : "proxy");
    expect(line.getAttribute("aria-label")).toBe(sentence);
    noSuccessColour(line);
  });

  it.each<[string, NetworkStatusDto, string, string]>([
    ["only a PAC script", { source: "system", state: "unsupported", reason: "pac" }, "代理不受支持", "不支持 PAC，请在代理软件中关闭 PAC 模式"],
    ["only SOCKS", { source: "system", state: "unsupported", reason: "socks" }, "代理不受支持", "不支持 SOCKS，请开启 HTTP 系统代理"],
    ["an address that is not http://", { source: "env", state: "unsupported", reason: "scheme" }, "网关不受支持", "网关地址须以 http:// 开头"],
    ["settings it cannot make out", { source: "system", state: "unsupported", reason: "unparsable" }, "代理不受支持", "无法识别系统代理设置，不会改为直连"],
    ["settings it could not read", { source: "system", state: "error", reason: "read_failed" }, "代理读取失败", "无法读取系统代理，沿用上次设置"],
  ])("warns about %s with a warning triangle", async (_name, status, compact, sentence) => {
    const line = await lineFor(status);
    expect(line.textContent).toBe(compact);
    expect(line.dataset["tone"]).toBe("warn");
    expect(line.className).toContain("text-warn");
    expect(line.querySelector("[data-mark]")?.getAttribute("data-mark")).toBe("warn");
    expect(line.getAttribute("aria-label")).toBe(sentence);
    noSuccessColour(line);
  });

  it.each<[string, NetworkStatusDto, RunMode, string]>([
    [
      "over a sane system proxy",
      { source: "system", state: "manual", proxy: { http: PROXY, https: PROXY }, lastProxyOutcome: { ok: false, at: NOW - 150_000, seq: 3 } },
      "local",
      "2 分钟前连接系统代理失败，请确认代理软件在运行",
    ],
    [
      "over an unsupported configuration",
      { source: "system", state: "unsupported", reason: "pac", lastProxyOutcome: { ok: false, at: NOW - 150_000, seq: 3 } },
      "local",
      "2 分钟前连接系统代理失败，请确认代理软件在运行",
    ],
    ["in server mode", { source: "env", state: "manual", lastProxyOutcome: { ok: false, at: NOW - 3 * 3_600_000, seq: 1 } }, "server", "3 小时前连接网关失败"],
  ])("puts a failed request through the proxy first, %s", async (_name, status, mode, sentence) => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const line = await lineFor(status, { mode });
    expect(line.textContent).toBe(mode === "server" ? "网关连接失败" : "代理连接失败");
    expect(line.dataset["tone"]).toBe("danger");
    expect(line.className).toContain("text-danger");
    expect(line.querySelector("[data-mark]")?.getAttribute("data-mark")).toBe("danger");
    expect(line.getAttribute("aria-label")?.startsWith(sentence)).toBe(true);
  });

  it("keeps its height and shows no words before the first reading", async () => {
    vi.stubGlobal("fetch", () => new Promise<Response>(() => undefined));
    renderApp(<SidebarNetwork collapsed={false} />);
    const row = screen.getByTestId("sidebar-network");
    expect(row.className).toContain("h-6");
    expect(row.textContent).toBe("");
    expect(screen.queryByTestId("sidebar-network-status")).toBeNull();
    // Still reserved a moment later: nothing is guessed while the reading is pending.
    await act(() => Promise.resolve());
    expect(screen.queryByTestId("sidebar-network-status")).toBeNull();
  });

  it("says the status is unknown, with a neutral question mark, when it was never read", async () => {
    mockApi({ [`GET ${STATUS_PATH}`]: READ_FAILS });
    renderApp(<SidebarNetwork collapsed={false} />);
    const line = await screen.findByTestId("sidebar-network-status");
    expect(line.textContent).toBe("网络状态未知");
    expect(line.dataset["tone"]).toBe("unknown");
    expect(line.className).toContain("text-muted");
    expect(line.querySelector("[data-mark]")?.getAttribute("data-mark")).toBe("unknown");
    expect(line.getAttribute("aria-label")).toBe("网络状态未知");
  });

  it("keeps the last words when a re-read fails and says in the tooltip that they are not current", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    let fail = false;
    mockApi({ [`GET ${STATUS_PATH}`]: () => (fail ? READ_FAILS : { body: { source: "system", state: "manual", proxy: { http: PROXY, https: PROXY } } }) });
    renderApp(<SidebarNetwork collapsed={false} />);
    await vi.waitFor(() => expect(screen.getByTestId("sidebar-network-status").textContent).toBe(`代理 ${PROXY}`));
    fail = true;
    await act(() => vi.advanceTimersByTimeAsync(NETWORK_STATUS_REFRESH_MS));
    const line = screen.getByTestId("sidebar-network-status");
    await vi.waitFor(() => expect(line.dataset["stale"]).toBe("true"));
    expect(line.textContent).toBe(`代理 ${PROXY}`);
    expect(line.dataset["tone"]).toBe("plain");
    expect(line.getAttribute("aria-label")).toBe(`系统代理 · ${PROXY}；状态未更新`);
    fireEvent.focus(line);
    await vi.waitFor(() => expect(screen.getByRole("tooltip").textContent).toBe(`网络出口系统代理地址${PROXY}状态未更新`));
  });
});

describe("SidebarNetwork tooltip and name", () => {
  it("gives the full sentence and the latest request through the proxy, as a relative time", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const line = await lineFor({ source: "system", state: "manual", proxy: { http: PROXY, https: PROXY }, lastProxyOutcome: { ok: true, at: NOW - 5 * 60_000, seq: 2 } });
    expect(line.textContent).toBe(`代理 ${PROXY}`);
    expect(line.getAttribute("aria-label")).toBe(`系统代理 · ${PROXY}；5 分钟前经代理请求成功`);
    fireEvent.focus(line);
    const tip = await screen.findByRole("tooltip");
    expect(tip.textContent).toBe(`网络出口系统代理地址${PROXY}最近5 分钟前请求成功`);
  });

  it("names a failed latest request as failed", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const line = await lineFor({ source: "env", state: "manual", lastProxyOutcome: { ok: false, at: NOW - 30_000, seq: 1 } }, { mode: "server" });
    expect(line.getAttribute("aria-label")).toBe("刚刚连接网关失败");
  });

  it("is reachable by keyboard while expanded, so cut-off words can be read in full", async () => {
    const line = await lineFor({ source: "system", state: "unsupported", reason: "pac" });
    expect(line.tabIndex).toBe(0);
    expect(line.className).toContain("focus-visible:outline");
    expect(line.querySelector(".truncate")?.textContent).toBe("代理不受支持");
    fireEvent.focus(line);
    expect((await screen.findByRole("tooltip")).textContent).toBe("网络不支持 PAC，请在代理软件中关闭 PAC 模式");
  });

  it("shows only the mark in the collapsed column, focusable and named by the full sentence", async () => {
    const line = await lineFor({ source: "system", state: "manual", proxy: { http: PROXY, https: PROXY } }, { collapsed: true });
    expect(line.textContent).toBe("");
    expect(line.querySelector("[data-mark]")?.getAttribute("data-mark")).toBe("proxy");
    expect(line.tabIndex).toBe(0);
    expect(line.getAttribute("role")).toBe("img");
    expect(line.getAttribute("aria-label")).toBe(`系统代理 · ${PROXY}`);
    fireEvent.focus(line);
    expect((await screen.findByRole("tooltip")).textContent).toBe(`网络出口系统代理地址${PROXY}`);
  });

  it("announces only changes of the compact words, never the first reading or a ticking time", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    let now = NOW;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    let status: NetworkStatusDto = { source: "system", state: "manual", proxy: { http: PROXY, https: PROXY }, lastProxyOutcome: { ok: true, at: NOW, seq: 1 } };
    mockApi({ [`GET ${STATUS_PATH}`]: () => ({ body: status }) });
    renderApp(<SidebarNetwork collapsed={false} />);
    const live = screen.getByTestId("sidebar-network-live");
    expect(live.getAttribute("role")).toBe("status");
    await vi.waitFor(() => expect(screen.getByTestId("sidebar-network-status").textContent).toBe(`代理 ${PROXY}`));
    expect(live.textContent).toBe("");

    // Time passes: the name's relative time moves, the announcement does not.
    now += 3 * 60_000;
    await act(() => vi.advanceTimersByTimeAsync(NETWORK_STATUS_REFRESH_MS));
    await vi.waitFor(() => expect(screen.getByTestId("sidebar-network-status").getAttribute("aria-label")).toContain("3 分钟前经代理请求成功"));
    expect(live.textContent).toBe("");

    status = { ...status, lastProxyOutcome: { ok: false, at: now, seq: 1 } };
    await act(() => vi.advanceTimersByTimeAsync(NETWORK_STATUS_REFRESH_MS));
    await vi.waitFor(() => expect(live.textContent).toBe("代理连接失败"));

    status = { source: "system", state: "off" };
    await act(() => vi.advanceTimersByTimeAsync(NETWORK_STATUS_REFRESH_MS));
    await vi.waitFor(() => expect(live.textContent).toBe("直连"));
    expect(live.textContent).not.toMatch(/前|刚刚/u);
  });
});

/** A component elsewhere in the app that only reads the shared status. */
function Reader() {
  const status = useNetworkStatus();
  return <span data-testid="reader">{status.data?.state ?? ""}</span>;
}

describe("SidebarNetwork polling", () => {
  function setVisibility(): (next: DocumentVisibilityState) => void {
    let visibility: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
    return (next) => {
      visibility = next;
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
    };
  }

  it("re-reads every NETWORK_STATUS_REFRESH_MS in local mode while visible, stops while hidden and reads again on return", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const show = setVisibility();
    const api = mockApi({ [`GET ${STATUS_PATH}`]: { body: { source: "system", state: "off" } } });
    renderApp(<SidebarNetwork collapsed={false} />);
    await vi.waitFor(() => expect(reads(api.calls)).toBe(1));
    await act(() => vi.advanceTimersByTimeAsync(NETWORK_STATUS_REFRESH_MS));
    expect(reads(api.calls)).toBe(2);

    show("hidden");
    await act(() => vi.advanceTimersByTimeAsync(NETWORK_STATUS_REFRESH_MS * 3));
    expect(reads(api.calls)).toBe(2);

    show("visible");
    await vi.waitFor(() => expect(reads(api.calls)).toBe(3));
    await act(() => vi.advanceTimersByTimeAsync(NETWORK_STATUS_REFRESH_MS));
    expect(reads(api.calls)).toBe(4);
  });

  it("re-reads every NETWORK_STATUS_REFRESH_SERVER_MS in server mode", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const show = setVisibility();
    const api = mockApi({ [`GET ${STATUS_PATH}`]: { body: { source: "env", state: "off" } } });
    renderApp(<SidebarNetwork collapsed={false} />, { mode: "server" });
    await vi.waitFor(() => expect(reads(api.calls)).toBe(1));
    // The local interval passes twice without a read; the server interval brings the next one.
    await act(() => vi.advanceTimersByTimeAsync(NETWORK_STATUS_REFRESH_MS * 2));
    expect(reads(api.calls)).toBe(1);
    await act(() => vi.advanceTimersByTimeAsync(NETWORK_STATUS_REFRESH_SERVER_MS - NETWORK_STATUS_REFRESH_MS * 2));
    expect(reads(api.calls)).toBe(2);

    show("hidden");
    await act(() => vi.advanceTimersByTimeAsync(NETWORK_STATUS_REFRESH_SERVER_MS * 2));
    expect(reads(api.calls)).toBe(2);
    show("visible");
    await vi.waitFor(() => expect(reads(api.calls)).toBe(3));
  });

  it("does not re-read a failed status any sooner than the next tick", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const api = mockApi({ [`GET ${STATUS_PATH}`]: READ_FAILS });
    renderApp(<SidebarNetwork collapsed={false} />);
    await vi.waitFor(() => expect(screen.getByTestId("sidebar-network-status").textContent).toBe("网络状态未知"));
    const first = reads(api.calls);
    // Half an interval later nothing was retried; afterwards exactly one read per interval.
    await act(() => vi.advanceTimersByTimeAsync(NETWORK_STATUS_REFRESH_MS / 2));
    expect(reads(api.calls)).toBe(first);
    await act(() => vi.advanceTimersByTimeAsync(NETWORK_STATUS_REFRESH_MS * 3));
    expect(reads(api.calls)).toBe(first + 3);
    expect(screen.getByTestId("sidebar-network-status").textContent).toBe("网络状态未知");
  });

  it("shares one read with every other subscriber, which never polls of its own", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const api = mockApi({ [`GET ${STATUS_PATH}`]: { body: { source: "system", state: "off" } } });
    renderApp(
      <>
        <SidebarNetwork collapsed={false} />
        <Reader />
        <Reader />
      </>,
    );
    await vi.waitFor(() => expect(screen.getAllByTestId("reader").map((reader) => reader.textContent)).toEqual(["off", "off"]));
    expect(reads(api.calls)).toBe(1);
    await act(() => vi.advanceTimersByTimeAsync(NETWORK_STATUS_REFRESH_MS * 2));
    expect(reads(api.calls)).toBe(3);
  });

  it("lets a subscriber on its own read the status once and then leave it be", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const api = mockApi({ [`GET ${STATUS_PATH}`]: { body: { source: "system", state: "manual", proxy: { http: PROXY } } } });
    renderApp(<Reader />);
    await vi.waitFor(() => expect(screen.getByTestId("reader").textContent).toBe("manual"));
    await act(() => vi.advanceTimersByTimeAsync(NETWORK_STATUS_REFRESH_MS * 4));
    expect(reads(api.calls)).toBe(1);
    expect(within(document.body).queryByTestId("sidebar-network")).toBeNull();
  });
});

describe("SidebarNetwork live updates", () => {
  it("follows a status that changes between reads", async () => {
    let status: NetworkStatusDto = { source: "system", state: "off" };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    mockApi({ [`GET ${STATUS_PATH}`]: () => ({ body: status }) });
    renderApp(<SidebarNetwork collapsed={false} />);
    await vi.waitFor(() => expect(screen.getByTestId("sidebar-network-status").textContent).toBe("直连"));
    status = { source: "system", state: "manual", proxy: { http: PROXY, https: PROXY } };
    await act(() => vi.advanceTimersByTimeAsync(NETWORK_STATUS_REFRESH_MS));
    await vi.waitFor(() => expect(screen.getByTestId("sidebar-network-status").textContent).toBe(`代理 ${PROXY}`));
  });
});
