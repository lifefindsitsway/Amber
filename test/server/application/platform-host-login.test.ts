import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BilibiliHostLogin } from "../../../src/server/adapters/platform/bilibili/host-login.ts";
import { XiaohongshuHostLogin } from "../../../src/server/adapters/platform/xiaohongshu/host-login.ts";
import { PlatformHostLoginService } from "../../../src/server/application/platform-host-login.ts";
import { PlatformRegistry } from "../../../src/server/application/platforms.ts";
import { amberError, isAmberError } from "../../../src/server/domain/errors.ts";
import { parseNetscapeCookies } from "../../../src/server/domain/platform-cookie.ts";
import type { Platform } from "../../../src/server/domain/platform.ts";
import type { HostBrowser, HostBrowserAvailability, HostBrowserSession, HostCookieMeta } from "../../../src/server/ports/host-browser.ts";
import type { Logger, LogFields } from "../../../src/server/ports/logger.ts";
import { HOST_BROWSER_LOGIN_CHECK_INTERVAL_MS, HOST_BROWSER_LOGIN_POLL_MS, HOST_BROWSER_LOGIN_TTL_MS } from "../../../src/shared/defaults.ts";
import { BOB, createHarness, gate, LOCAL, type Harness } from "../../fixtures/pipeline/harness.ts";
import { countRows } from "../../tools/sqlite.ts";

/** One window of the fake host browser: cookies "on disk" and an export the test scripts. */
class FakeSession implements HostBrowserSession {
  cookies: HostCookieMeta[] = [];
  /** Netscape lines of the profile, or an error the export fails with. */
  exportLines: string[] | Error = [];
  exports = 0;
  closes = 0;
  readonly exited: Promise<void>;
  private gone = false;
  private resolveExit: () => void = () => undefined;

  readonly id: string;
  readonly url: string;

  constructor(id: string, url: string) {
    this.id = id;
    this.url = url;
    this.exited = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
  }

  async cookieSnapshot(domains: readonly string[]): Promise<HostCookieMeta[]> {
    return this.cookies.filter((cookie) => domains.some((domain) => cookie.host.replace(/^\./u, "").endsWith(domain.replace(/^\./u, ""))));
  }

  async exportCookies(_domains: readonly string[], _signal: AbortSignal): Promise<string> {
    this.exports += 1;
    if (this.exportLines instanceof Error) throw this.exportLines;
    return ["# Netscape HTTP Cookie File", ...this.exportLines, ""].join("\n");
  }

  hasExited(): boolean {
    return this.gone;
  }

  /** The user closes the window. */
  exit(): void {
    this.gone = true;
    this.resolveExit();
  }

  async close(): Promise<void> {
    this.closes += 1;
    this.exit();
  }
}

class FakeHostBrowser implements HostBrowser {
  readonly sessions: FakeSession[] = [];
  available: HostBrowserAvailability = { ok: true };
  openError: Error | undefined;
  /** Held open until released, to look at an attempt while it launches. */
  launch: Promise<void> | undefined;

  availability(): HostBrowserAvailability {
    return this.available;
  }

  async open(attemptId: string, url: string): Promise<HostBrowserSession> {
    await this.launch;
    if (this.openError !== undefined) throw this.openError;
    const session = new FakeSession(attemptId, url);
    this.sessions.push(session);
    return session;
  }

  async sweep(): Promise<void> {}

  last(): FakeSession {
    const session = this.sessions.at(-1);
    if (session === undefined) throw new Error("no window was opened");
    return session;
  }
}

/** Records every log call, so a test can prove no cookie reached the log. */
function capturingLogger(lines: string[]): Logger {
  const record = (level: string) => (message: string, fields?: LogFields) => void lines.push(JSON.stringify({ level, message, ...fields }));
  const logger: Logger = { debug: record("debug"), info: record("info"), warn: record("warn"), error: record("error"), child: () => logger };
  return logger;
}

const meta = (host: string, name: string, cipherDigest: string, expiresAt?: number): HostCookieMeta => ({ host, name, cipherDigest, ...(expiresAt === undefined ? {} : { expiresAt }) });
const BILI_LOGIN = [meta(".bilibili.com", "SESSDATA", "d1"), meta(".bilibili.com", "bili_jct", "d2")];
const BILI_LINES = [
  ".bilibili.com\tTRUE\t/\tTRUE\t0\tSESSDATA\t<placeholder-session>",
  ".bilibili.com\tTRUE\t/\tFALSE\t0\tbili_jct\t<placeholder-csrf>",
  ".example.com\tTRUE\t/\tTRUE\t0\tforeign_cookie\t<placeholder-foreign>",
];

const open: Harness[] = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});
afterEach(async () => {
  vi.useRealTimers();
  for (const created of open.splice(0)) await created.close();
});

function setup(options: { session?: { valid(): boolean } | null } = {}) {
  const h = createHarness();
  open.push(h);
  const browser = new FakeHostBrowser();
  const lines: string[] = [];
  const ids: string[] = [];
  const service = new PlatformHostLoginService({
    browser,
    logins: [new BilibiliHostLogin(), new XiaohongshuHostLogin()],
    accounts: h.platformAccounts,
    platforms: new PlatformRegistry([h.platforms.bilibili, h.platforms.youtube, h.platforms.xiaohongshu, h.platforms.douyin]),
    logger: capturingLogger(lines),
    newId: () => {
      const id = h.newId();
      ids.push(id);
      return id;
    },
  });
  const session = options.session ?? null;
  const start = (platform: Platform = "bilibili", principal = LOCAL) => service.start(principal, session, platform);
  const status = (attemptId: string, platform: Platform = "bilibili", principal = LOCAL) => service.status(principal, platform, attemptId).status;
  return { h, browser, service, lines, ids, start, status };
}

/** One poll of the cookie store, and everything it led to. */
const poll = (times = 1) => vi.advanceTimersByTimeAsync(HOST_BROWSER_LOGIN_POLL_MS * times);
const settle = () => vi.advanceTimersByTimeAsync(0);

const accountOf = (h: Harness, platform: Platform = "bilibili", userId = LOCAL.userId) =>
  h.repository.withTransaction((scope) => scope.platformAccounts.get(userId, platform));

async function codeOf(work: () => Promise<unknown> | unknown): Promise<string | undefined> {
  try {
    await work();
  } catch (error) {
    return isAmberError(error) ? error.appError.code : `non-AmberError: ${String(error)}`;
  }
  return undefined;
}

describe("PlatformHostLoginService", () => {
  it("opens the platform's login page, confirms the login with the platform, stores it as valid and closes the browser", async () => {
    const s = setup();
    const startedAt = Date.now();
    const attempt = await s.start();
    expect(attempt).toEqual({ attemptId: expect.any(String), expiresAt: startedAt + HOST_BROWSER_LOGIN_TTL_MS });
    const window = s.browser.last();
    expect(window).toMatchObject({ id: attempt.attemptId, url: "https://passport.bilibili.com/login" });
    expect(s.status(attempt.attemptId)).toBe("waiting");

    await poll();
    expect(s.status(attempt.attemptId)).toBe("waiting");
    expect(window.exports).toBe(0);

    window.cookies = BILI_LOGIN;
    window.exportLines = BILI_LINES;
    await poll();
    expect(s.status(attempt.attemptId)).toBe("confirmed");
    expect(s.h.platforms.bilibili.callsOf("checkCredential")).toHaveLength(1);
    expect(accountOf(s.h)).toMatchObject({ status: "valid", checkedAt: expect.any(Number) });
    const stored = parseNetscapeCookies((await s.h.platformAccounts.credentialFor(LOCAL.userId, "bilibili")?.cookies()) ?? "");
    expect(stored.map((cookie) => cookie.name).sort()).toEqual(["SESSDATA", "bili_jct"]);
    expect(window.closes).toBe(1);

    // Nothing more happens once it is over.
    await poll(3);
    expect(window.exports).toBe(1);
  });

  it("stores a login the platform cannot judge right now as not yet confirmed", async () => {
    const s = setup();
    s.h.platforms.bilibili.credentialStatus = "unknown";
    const { attemptId } = await s.start();
    Object.assign(s.browser.last(), { cookies: BILI_LOGIN, exportLines: BILI_LINES });
    await poll();
    expect(s.status(attemptId)).toBe("confirmed");
    expect(accountOf(s.h)).toMatchObject({ status: "unknown" });
    expect(accountOf(s.h)?.checkedAt).toBeUndefined();
    expect(s.browser.last().closes).toBe(1);
  });

  it("stores nothing the platform turns down and asks again only once the cookies changed, at most every check interval", async () => {
    const s = setup();
    s.h.platforms.bilibili.credentialStatus = "expired";
    const { attemptId } = await s.start();
    const window = s.browser.last();
    Object.assign(window, { cookies: BILI_LOGIN, exportLines: BILI_LINES });
    await poll();
    expect(s.status(attemptId)).toBe("waiting");
    expect(accountOf(s.h)).toBeUndefined();
    const checks = () => s.h.platforms.bilibili.callsOf("checkCredential").length;
    expect(checks()).toBe(1);

    // The same cookies are not asked about again.
    await vi.advanceTimersByTimeAsync(HOST_BROWSER_LOGIN_CHECK_INTERVAL_MS * 2);
    expect(checks()).toBe(1);

    // Changed cookies are, once the check interval since the last check has passed.
    s.h.platforms.bilibili.credentialStatus = "valid";
    window.cookies = [meta(".bilibili.com", "SESSDATA", "d3"), meta(".bilibili.com", "bili_jct", "d4")];
    await poll();
    expect(checks()).toBe(2);
    expect(s.status(attemptId)).toBe("confirmed");
    expect(accountOf(s.h)).toMatchObject({ status: "valid" });
  });

  it("waits out the check interval before asking about a changed candidate", async () => {
    const s = setup();
    s.h.platforms.bilibili.credentialStatus = "expired";
    const { attemptId } = await s.start();
    const window = s.browser.last();
    Object.assign(window, { cookies: BILI_LOGIN, exportLines: BILI_LINES });
    await poll();
    window.cookies = [meta(".bilibili.com", "SESSDATA", "d5"), meta(".bilibili.com", "bili_jct", "d6")];
    await poll();
    const checks = () => s.h.platforms.bilibili.callsOf("checkCredential").length;
    expect(checks()).toBe(1);
    await vi.advanceTimersByTimeAsync(HOST_BROWSER_LOGIN_CHECK_INTERVAL_MS);
    expect(checks()).toBe(2);
    expect(s.status(attemptId)).toBe("waiting");
  });

  it("tries again later when the cookies cannot be exported yet or hold nothing of the platform", async () => {
    const s = setup();
    const { attemptId } = await s.start();
    const window = s.browser.last();
    window.cookies = BILI_LOGIN;
    window.exportLines = amberError("browser_cookies_unavailable", "scripted");
    await poll();
    expect(s.status(attemptId)).toBe("waiting");
    window.exportLines = [".example.com\tTRUE\t/\tTRUE\t0\tforeign_cookie\t<placeholder-foreign>"];
    await vi.advanceTimersByTimeAsync(HOST_BROWSER_LOGIN_CHECK_INTERVAL_MS);
    expect(s.status(attemptId)).toBe("waiting");
    expect(window.exports).toBe(2);
    expect(s.h.platforms.bilibili.callsOf("checkCredential")).toEqual([]);
    window.exportLines = BILI_LINES;
    await vi.advanceTimersByTimeAsync(HOST_BROWSER_LOGIN_CHECK_INTERVAL_MS);
    expect(s.status(attemptId)).toBe("confirmed");
  });

  it("treats a check that throws as no verdict: nothing is stored and it is asked again later", async () => {
    const s = setup();
    let calls = 0;
    s.h.platforms.bilibili.checkCredential = async () => {
      calls += 1;
      if (calls === 1) throw new Error("scripted");
      return "valid";
    };
    const { attemptId } = await s.start();
    Object.assign(s.browser.last(), { cookies: BILI_LOGIN, exportLines: BILI_LINES });
    await poll();
    expect(s.status(attemptId)).toBe("waiting");
    expect(accountOf(s.h)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(HOST_BROWSER_LOGIN_CHECK_INTERVAL_MS);
    expect(s.status(attemptId)).toBe("confirmed");
  });

  it("keeps a Chromium export's expiry as written (microseconds since 1601) and the login usable", async () => {
    const s = setup();
    const { attemptId } = await s.start();
    Object.assign(s.browser.last(), {
      cookies: BILI_LOGIN,
      exportLines: [".bilibili.com\tTRUE\t/\tTRUE\t13440431981187134\tSESSDATA\t<placeholder-session>", ".bilibili.com\tTRUE\t/\tFALSE\t13440431981187134\tbili_jct\t<placeholder-csrf>"],
    });
    await poll();
    expect(s.status(attemptId)).toBe("confirmed");
    const stored = parseNetscapeCookies((await s.h.platformAccounts.credentialFor(LOCAL.userId, "bilibili")?.cookies()) ?? "");
    expect(stored.map((cookie) => cookie.expires)).toEqual([13440431981187134, 13440431981187134]);
  });

  it("ends as expired after its lifetime and closes the browser", async () => {
    const s = setup();
    const { attemptId } = await s.start();
    await vi.advanceTimersByTimeAsync(HOST_BROWSER_LOGIN_TTL_MS + HOST_BROWSER_LOGIN_POLL_MS);
    expect(s.status(attemptId)).toBe("expired");
    expect(s.browser.last().closes).toBe(1);
    expect(accountOf(s.h)).toBeUndefined();
  });

  it("ends as cancelled once the session that started it is no longer valid", async () => {
    let valid = true;
    const s = setup({ session: { valid: () => valid } });
    const { attemptId } = await s.start();
    await poll();
    expect(s.status(attemptId)).toBe("waiting");
    valid = false;
    Object.assign(s.browser.last(), { cookies: BILI_LOGIN, exportLines: BILI_LINES });
    await poll();
    expect(s.status(attemptId)).toBe("cancelled");
    expect(s.browser.last().closes).toBe(1);
    expect(accountOf(s.h)).toBeUndefined();
  });

  it("ends as closed when the user closes the window without logging in", async () => {
    const s = setup();
    const { attemptId } = await s.start();
    await poll();
    s.browser.last().exit();
    await settle();
    expect(s.status(attemptId)).toBe("closed");
    expect(s.browser.last().exports).toBe(0);
    expect(s.browser.last().closes).toBe(1);
  });

  it("confirms at once a login the browser wrote as the user closed it", async () => {
    const s = setup();
    const { attemptId } = await s.start();
    await poll();
    const window = s.browser.last();
    Object.assign(window, { cookies: BILI_LOGIN, exportLines: BILI_LINES });
    window.exit();
    await settle();
    expect(s.status(attemptId)).toBe("confirmed");
    expect(accountOf(s.h)).toMatchObject({ status: "valid" });
    expect(window.closes).toBe(1);
  });

  it("ends as closed when the window is closed on cookies the platform turns down", async () => {
    const s = setup();
    s.h.platforms.bilibili.credentialStatus = "expired";
    const { attemptId } = await s.start();
    await poll();
    const window = s.browser.last();
    // Not the login hint, but something changed: worth one look.
    Object.assign(window, { cookies: [meta(".bilibili.com", "buvid3", "v1")], exportLines: [".bilibili.com\tTRUE\t/\tFALSE\t0\tbuvid3\t<placeholder-visitor>"] });
    window.exit();
    await settle();
    expect(s.status(attemptId)).toBe("closed");
    expect(s.h.platforms.bilibili.callsOf("checkCredential")).toHaveLength(1);
    expect(accountOf(s.h)).toBeUndefined();
  });

  it("keeps one window per instance: another user or platform is busy, the same user and platform replaces it", async () => {
    const s = setup();
    const first = await s.start();
    expect(await codeOf(() => s.start("bilibili", BOB))).toBe("conflict.host_browser_busy");
    expect(await codeOf(() => s.start("xiaohongshu"))).toBe("conflict.host_browser_busy");
    expect(s.browser.sessions).toHaveLength(1);

    const second = await s.start();
    expect(s.browser.sessions).toHaveLength(2);
    expect(s.browser.sessions[0]?.closes).toBe(1);
    expect(s.status(first.attemptId)).toBe("cancelled");
    expect(s.status(second.attemptId)).toBe("waiting");

    // Once it is over, anyone may open one.
    await s.service.cancel(LOCAL, "bilibili", second.attemptId);
    const bobs = await s.start("bilibili", BOB);
    expect(s.status(bobs.attemptId, "bilibili", BOB)).toBe("waiting");
  });

  it("closes the replaced window before the new one opens", async () => {
    const s = setup();
    await s.start();
    const old = s.browser.last();
    let closedBeforeOpen = false;
    const open = s.browser.open.bind(s.browser);
    s.browser.open = async (id, url) => {
      closedBeforeOpen = old.closes === 1;
      return open(id, url);
    };
    await s.start();
    expect(closedBeforeOpen).toBe(true);
  });

  it("cancels on request; unknown ids and other users' attempts are not found", async () => {
    const s = setup();
    const { attemptId } = await s.start();
    expect(await codeOf(() => s.service.cancel(BOB, "bilibili", attemptId))).toBe("not_found");
    expect(await codeOf(() => s.status(attemptId, "bilibili", BOB))).toBe("not_found");
    expect(await codeOf(() => s.status(attemptId, "xiaohongshu"))).toBe("not_found");
    expect(await codeOf(() => s.status("01UNKNOWNATTEMPT0000000000"))).toBe("not_found");
    await s.service.cancel(LOCAL, "bilibili", attemptId);
    expect(s.status(attemptId)).toBe("cancelled");
    expect(s.browser.last().closes).toBe(1);
    // Cancelling again changes nothing.
    await s.service.cancel(LOCAL, "bilibili", attemptId);
    expect(s.browser.last().closes).toBe(1);
  });

  it("refuses platforms without an official login window, and a browser that cannot be used", async () => {
    const s = setup();
    expect(await codeOf(() => s.start("youtube"))).toBe("not_found");
    expect(await codeOf(() => s.start("douyin"))).toBe("not_found");

    s.browser.available = { ok: false, reason: "no_display" };
    let error: unknown;
    await s.start().catch((caught: unknown) => {
      error = caught;
    });
    expect(isAmberError(error) && error.appError).toMatchObject({ code: "conflict.host_browser_unavailable", details: { reason: "no_display" } });

    s.browser.available = { ok: true };
    s.browser.openError = amberError("conflict", "scripted", { code: "conflict.host_browser_unavailable", details: { reason: "launch_failed" } });
    expect(await codeOf(() => s.start())).toBe("conflict.host_browser_unavailable");
    // A failure that is not the adapter's own is reported the same way.
    s.browser.openError = new Error("scripted");
    await s.start().catch((caught: unknown) => {
      error = caught;
    });
    expect(isAmberError(error) && error.appError).toMatchObject({ code: "conflict.host_browser_unavailable", details: { reason: "launch_failed" } });
    // A failed launch does not hold the instance's window.
    s.browser.openError = undefined;
    expect(await codeOf(() => s.start("xiaohongshu"))).toBeUndefined();
  });

  it("records a failed launch as failed with its reason", async () => {
    const s = setup();
    const release = gate();
    s.browser.launch = release.promise;
    s.browser.openError = amberError("conflict", "scripted", { code: "conflict.host_browser_unavailable", details: { reason: "launch_failed" } });
    const starting = s.start();
    await settle();
    // The caller does not know the id yet, but the attempt already exists while it launches.
    const attemptId = s.ids.at(-1) ?? "";
    expect(s.status(attemptId)).toBe("waiting");
    release.open();
    await expect(starting).rejects.toThrow();
    expect(s.service.status(LOCAL, "bilibili", attemptId)).toEqual({ status: "failed", reason: "launch_failed" });
  });

  it("reads Xiaohongshu's login from a new or changed web_session, never from the visitor's", async () => {
    const s = setup();
    const { attemptId } = await s.start("xiaohongshu");
    const window = s.browser.last();
    expect(window.url).toBe("https://www.xiaohongshu.com/explore");
    window.cookies = [meta(".xiaohongshu.com", "web_session", "visitor"), meta(".xiaohongshu.com", "a1", "v")];
    await poll();
    await vi.advanceTimersByTimeAsync(HOST_BROWSER_LOGIN_CHECK_INTERVAL_MS);
    expect(s.h.platforms.xiaohongshu.callsOf("checkCredential")).toEqual([]);
    window.cookies = [meta(".xiaohongshu.com", "web_session", "logged-in"), meta(".xiaohongshu.com", "a1", "v")];
    window.exportLines = [".xiaohongshu.com\tTRUE\t/\tTRUE\t0\tweb_session\t<placeholder-session>"];
    await poll();
    expect(s.status(attemptId, "xiaohongshu")).toBe("confirmed");
    expect(accountOf(s.h, "xiaohongshu")).toMatchObject({ status: "valid" });
  });

  it("keeps waiting on a Xiaohongshu candidate the platform cannot judge, and confirms it once the platform says valid", async () => {
    const s = setup();
    s.h.platforms.xiaohongshu.credentialStatus = "unknown";
    const { attemptId } = await s.start("xiaohongshu");
    // The first look is the baseline: nothing written yet.
    await poll();
    const window = s.browser.last();
    Object.assign(window, {
      cookies: [meta(".xiaohongshu.com", "web_session", "candidate")],
      exportLines: [".xiaohongshu.com\tTRUE\t/\tTRUE\t0\tweb_session\t<placeholder-session>"],
    });
    await poll();
    expect(s.status(attemptId, "xiaohongshu")).toBe("waiting");
    expect(accountOf(s.h, "xiaohongshu")).toBeUndefined();
    // Not remembered as turned down: the same cookies are asked about again.
    s.h.platforms.xiaohongshu.credentialStatus = "valid";
    await vi.advanceTimersByTimeAsync(HOST_BROWSER_LOGIN_CHECK_INTERVAL_MS);
    expect(s.h.platforms.xiaohongshu.callsOf("checkCredential")).toHaveLength(2);
    expect(s.status(attemptId, "xiaohongshu")).toBe("confirmed");
    expect(accountOf(s.h, "xiaohongshu")).toMatchObject({ status: "valid" });
  });

  it("ends as closed, storing nothing, when the window closes on a Xiaohongshu candidate the platform cannot judge", async () => {
    const s = setup();
    s.h.platforms.xiaohongshu.credentialStatus = "unknown";
    const { attemptId } = await s.start("xiaohongshu");
    await poll();
    const window = s.browser.last();
    Object.assign(window, {
      cookies: [meta(".xiaohongshu.com", "web_session", "candidate")],
      exportLines: [".xiaohongshu.com\tTRUE\t/\tTRUE\t0\tweb_session\t<placeholder-session>"],
    });
    window.exit();
    await settle();
    expect(s.status(attemptId, "xiaohongshu")).toBe("closed");
    expect(s.h.platforms.xiaohongshu.callsOf("checkCredential")).toHaveLength(1);
    expect(accountOf(s.h, "xiaohongshu")).toBeUndefined();
    expect(window.closes).toBe(1);
  });

  it("never logs a cookie, its value or the profile's contents", async () => {
    const s = setup();
    s.h.platforms.bilibili.credentialStatus = "expired";
    const { attemptId } = await s.start();
    const window = s.browser.last();
    Object.assign(window, { cookies: BILI_LOGIN, exportLines: BILI_LINES });
    await poll();
    window.exportLines = amberError("browser_cookies_unavailable", "scripted");
    window.cookies = [meta(".bilibili.com", "SESSDATA", "d7"), meta(".bilibili.com", "bili_jct", "d8")];
    await vi.advanceTimersByTimeAsync(HOST_BROWSER_LOGIN_CHECK_INTERVAL_MS);
    window.exit();
    await settle();
    expect(s.status(attemptId)).toBe("closed");
    const logged = s.lines.join("\n");
    expect(logged).toContain(attemptId);
    for (const secret of ["placeholder", "SESSDATA", "bili_jct", "foreign_cookie", "passport.bilibili.com", "d1", "d7"]) {
      expect(logged, secret).not.toContain(secret);
    }
  });

  it("closes every window at shutdown and refuses new ones afterwards", async () => {
    const s = setup();
    const { attemptId } = await s.start();
    await s.service.close();
    expect(s.status(attemptId)).toBe("cancelled");
    expect(s.browser.last().closes).toBe(1);
    expect(await codeOf(() => s.start())).toBe("conflict");
    expect(s.browser.sessions).toHaveLength(1);
  });
});

describe("PlatformHostLoginService with the other login writes", () => {
  it("ends when cookies are pasted, the login is removed, the user is suspended or a QR attempt begins", async () => {
    const s = setup();
    const interrupts: Array<[string, () => void]> = [
      ["pasted", () => s.h.platformAccounts.putCookies(LOCAL, "bilibili", "amber_pasted=<placeholder>")],
      ["removed", () => s.h.platformAccounts.delete(LOCAL, "bilibili")],
      ["suspended", () => s.h.platformAccounts.coordinator.cancelOwner(LOCAL.userId)],
      ["reset", () => s.h.platformAccounts.coordinator.cancelAll()],
      ["qr", () => s.h.platformAccounts.coordinator.begin(LOCAL.userId, "bilibili", { session: null, cancel: () => undefined })],
    ];
    for (const [name, interrupt] of interrupts) {
      const { attemptId } = await s.start();
      interrupt();
      await settle();
      expect(s.status(attemptId), name).toBe("cancelled");
      expect(s.browser.last().closes, name).toBe(1);
    }
    expect(countRows(s.h.db, "platform_account")).toBe(0);
  });

  it("does not store a confirmation that arrives after pasted cookies replaced the attempt", async () => {
    const s = setup();
    const release = gate();
    s.h.platforms.bilibili.checkCredential = async () => {
      await release.promise;
      return "valid";
    };
    const { attemptId } = await s.start();
    Object.assign(s.browser.last(), { cookies: BILI_LOGIN, exportLines: BILI_LINES });
    await poll();
    expect(s.status(attemptId)).toBe("checking");
    s.h.platformAccounts.putCookies(LOCAL, "bilibili", "amber_pasted=<placeholder>");
    release.open();
    await settle();
    expect(s.status(attemptId)).toBe("cancelled");
    const stored = parseNetscapeCookies((await s.h.platformAccounts.credentialFor(LOCAL.userId, "bilibili")?.cookies()) ?? "");
    expect(stored.map((cookie) => cookie.name)).toEqual(["amber_pasted"]);
    expect(accountOf(s.h)).toMatchObject({ status: "unknown" });
  });

  it("does not store a confirmation once the user was suspended", async () => {
    const s = setup();
    const { attemptId } = await s.start();
    s.h.repository.withTransaction((scope) => {
      const user = scope.users.get(LOCAL.userId);
      if (user !== undefined) scope.users.update({ ...user, status: "suspended" });
    });
    Object.assign(s.browser.last(), { cookies: BILI_LOGIN, exportLines: BILI_LINES });
    await poll();
    expect(s.status(attemptId)).toBe("cancelled");
    expect(accountOf(s.h)).toBeUndefined();
  });
});
