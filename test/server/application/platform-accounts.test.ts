import { afterEach, describe, expect, it, vi } from "vitest";
import { amberError, isAmberError } from "../../../src/server/domain/errors.ts";
import { PlatformAccountService } from "../../../src/server/application/platform-accounts.ts";
import { PlatformRegistry } from "../../../src/server/application/platforms.ts";
import type { Platform } from "../../../src/server/domain/platform.ts";
import type { PlatformSourceAdapter } from "../../../src/server/ports/platform-source.ts";
import { PLATFORM_COOKIE_BROWSER_DEFAULT } from "../../../src/shared/defaults.ts";
import { BOB, createHarness, gate, LOCAL, type Harness } from "../../fixtures/pipeline/harness.ts";
import { countRows } from "../../tools/sqlite.ts";

// A distinctive cookie name so its plaintext can be searched for in every table.
const COOKIE = "amber_test_cookie=<placeholder>";
const NETSCAPE = [
  "# Netscape HTTP Cookie File",
  ".bilibili.com\tTRUE\t/\tTRUE\t0\tamber_test_cookie\t<placeholder>",
  ".example.com\tTRUE\t/\tTRUE\t0\tforeign_cookie\t<placeholder>",
  "",
].join("\n");
const signal = new AbortController().signal;
const NO_METHODS = { hostLogin: [], browserCookies: [], qrLogin: [] };

/** A login handed over by a background attempt that the platform confirmed. */
function saveConfirmed(h: Harness, userId: string, platform: Platform, cookies: string): boolean {
  const ticket = h.platformAccounts.coordinator.begin(userId, platform, { session: null, cancel: () => undefined });
  return h.platformAccounts.saveAttemptLogin(ticket, cookies, "valid");
}

const open: Harness[] = [];
function harness(): Harness {
  const created = createHarness();
  open.push(created);
  return created;
}
afterEach(async () => {
  for (const created of open.splice(0)) await created.close();
});

async function codeOf(work: () => unknown): Promise<string | undefined> {
  try {
    await work();
  } catch (error) {
    return isAmberError(error) ? error.appError.code : `non-AmberError: ${String(error)}`;
  }
  return undefined;
}

/** Every value of every table, as text, to prove a plaintext appears nowhere. */
function everyStoredValue(h: Harness): string {
  const tables = h.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
  return tables
    .map(({ name }) =>
      (h.db.prepare(`SELECT * FROM "${name}"`).all() as Array<Record<string, unknown>>)
        .map((row) => Object.values(row).map((value) => (Buffer.isBuffer(value) ? value.toString("latin1") : String(value))).join("|"))
        .join("\n"),
    )
    .join("\n");
}

function accountOf(h: Harness, platform: Platform, userId = LOCAL.userId) {
  return h.repository.withTransaction((scope) => scope.platformAccounts.get(userId, platform));
}

describe("PlatformAccountService", () => {
  it("lists every platform, with or without an account", () => {
    const h = harness();
    expect(h.platformAccounts.list(LOCAL, NO_METHODS)).toEqual({
      accounts: [
        { platform: "bilibili", credentialStatus: "missing", hasCredential: false },
        { platform: "youtube", credentialStatus: "missing", hasCredential: false },
        { platform: "xiaohongshu", credentialStatus: "missing", hasCredential: false },
      ],
      methods: NO_METHODS,
    });
    h.platformAccounts.putCookies(LOCAL, "youtube", "amber_test_cookie=<placeholder>");
    expect(h.platformAccounts.list(LOCAL, NO_METHODS).accounts[1]).toEqual({ platform: "youtube", credentialStatus: "configured", hasCredential: true, status: "unknown" });
    // Another user's view is untouched.
    expect(h.platformAccounts.list(BOB, NO_METHODS).accounts.every((account) => !account.hasCredential)).toBe(true);
  });

  it("stores cookies as status unknown without checking them, and replaces them in place", async () => {
    const h = harness();
    const dto = h.platformAccounts.putCookies(LOCAL, "bilibili", COOKIE);
    expect(dto).toEqual({ platform: "bilibili", credentialStatus: "configured", hasCredential: true, status: "unknown" });
    expect(h.platforms.bilibili.callsOf("checkCredential")).toEqual([]);
    const first = accountOf(h, "bilibili");

    await h.platformAccounts.check(LOCAL, "bilibili", signal);
    expect(accountOf(h, "bilibili")?.status).toBe("valid");
    h.platformAccounts.putCookies(LOCAL, "bilibili", NETSCAPE);
    const second = accountOf(h, "bilibili");
    expect(second).toMatchObject({ id: first?.id, credentialRef: first?.credentialRef, status: "unknown" });
    expect(second?.checkedAt).toBeUndefined();
    expect(countRows(h.db, "secret")).toBe(1);
    expect(countRows(h.db, "platform_account")).toBe(1);
  });

  it("imports a Xiaohongshu login from cookies.txt or a Cookie header, keeping only its domain's cookies", async () => {
    const h = harness();
    const cookiesTxt = [
      "# Netscape HTTP Cookie File",
      ".xiaohongshu.com\tTRUE\t/\tTRUE\t0\tamber_test_cookie\t<placeholder>",
      "www.xiaohongshu.com\tFALSE\t/\tTRUE\t0\tamber_web_session\t<placeholder>",
      ".bilibili.com\tTRUE\t/\tTRUE\t0\tforeign_cookie\t<placeholder>",
      ".notxiaohongshu.com\tTRUE\t/\tTRUE\t0\tlookalike_cookie\t<placeholder>",
      "",
    ].join("\n");
    expect(h.platformAccounts.putCookies(LOCAL, "xiaohongshu", cookiesTxt)).toEqual({
      platform: "xiaohongshu",
      credentialStatus: "configured",
      hasCredential: true,
      status: "unknown",
    });
    const fromFile = (await h.platformAccounts.credentialFor(LOCAL.userId, "xiaohongshu")?.cookies()) ?? "";
    expect(fromFile).toContain("amber_test_cookie");
    expect(fromFile).toContain("amber_web_session");
    expect(fromFile).not.toContain("foreign_cookie");
    expect(fromFile).not.toContain("lookalike_cookie");

    expect(h.platformAccounts.putCookies(LOCAL, "xiaohongshu", "Cookie: amber_a1=<placeholder>; amber_web_session=<placeholder>")).toMatchObject({ hasCredential: true, status: "unknown" });
    const fromHeader = (await h.platformAccounts.credentialFor(LOCAL.userId, "xiaohongshu")?.cookies()) ?? "";
    expect(fromHeader).toMatch(/^\.xiaohongshu\.com\tTRUE\t\/\tTRUE\t\d+\tamber_a1\t<placeholder>$/m);
    expect(fromHeader).not.toContain("amber_test_cookie");
    expect(countRows(h.db, "secret")).toBe(1);
    expect(everyStoredValue(h)).not.toContain("amber_web_session");
    expect(JSON.stringify(h.platformAccounts.list(LOCAL, NO_METHODS))).not.toContain("placeholder");
    expect(await codeOf(() => h.platformAccounts.putCookies(LOCAL, "xiaohongshu", NETSCAPE))).toBe("invalid_request.cookie_format");
  });

  it("keeps only the platform's cookies, in canonical Netscape form, and rejects input with none", async () => {
    const h = harness();
    h.platformAccounts.putCookies(LOCAL, "bilibili", NETSCAPE);
    const cookies = await h.platformAccounts.credentialFor(LOCAL.userId, "bilibili")?.cookies();
    expect(cookies).toContain("amber_test_cookie");
    expect(cookies).not.toContain("foreign_cookie");
    expect(cookies?.startsWith("# Netscape HTTP Cookie File")).toBe(true);

    expect(await codeOf(() => h.platformAccounts.putCookies(LOCAL, "youtube", NETSCAPE))).toBe("invalid_request.cookie_format");
    expect(accountOf(h, "youtube")).toBeUndefined();
  });

  it("records valid and expired checks but leaves the status alone on unknown or a network error", async () => {
    const h = harness();
    expect(await codeOf(() => h.platformAccounts.check(LOCAL, "bilibili", signal))).toBe("not_found");
    h.platformAccounts.putCookies(LOCAL, "bilibili", COOKIE);

    h.platforms.bilibili.credentialStatus = "expired";
    expect(await h.platformAccounts.check(LOCAL, "bilibili", signal)).toEqual({ status: "expired" });
    const expired = accountOf(h, "bilibili");
    expect(expired?.status).toBe("expired");
    expect(typeof expired?.checkedAt).toBe("number");

    h.platforms.bilibili.credentialStatus = "unknown";
    expect(await h.platformAccounts.check(LOCAL, "bilibili", signal)).toEqual({ status: "unknown" });
    expect(accountOf(h, "bilibili")).toEqual(expired);

    h.platforms.bilibili.checkCredential = async () => Promise.reject(amberError("source_unreachable", "scripted"));
    expect(await codeOf(() => h.platformAccounts.check(LOCAL, "bilibili", signal))).toBe("source_unreachable");
    expect(accountOf(h, "bilibili")).toEqual(expired);
  });

  it("deletes the account together with its Secret, and answers not_found when there is none", async () => {
    const h = harness();
    expect(await codeOf(() => h.platformAccounts.delete(LOCAL, "bilibili"))).toBe("not_found");
    h.platformAccounts.putCookies(LOCAL, "bilibili", COOKIE);
    expect(await codeOf(() => h.platformAccounts.delete(BOB, "bilibili"))).toBe("not_found");
    h.platformAccounts.delete(LOCAL, "bilibili");
    expect(countRows(h.db, "platform_account")).toBe(0);
    expect(countRows(h.db, "secret")).toBe(0);
    expect(h.platformAccounts.credentialFor(LOCAL.userId, "bilibili")).toBeUndefined();
  });

  it("decrypts the cookie only when an adapter asks for it", async () => {
    const h = harness();
    h.platformAccounts.putCookies(LOCAL, "bilibili", COOKIE);
    const reveal = vi.spyOn(h.secrets, "reveal");
    const credential = h.platformAccounts.credentialFor(LOCAL.userId, "bilibili");
    expect(credential?.platform).toBe("bilibili");
    expect(reveal).not.toHaveBeenCalled();
    expect(await credential?.cookies()).toContain("amber_test_cookie\t<placeholder>");
    expect(reveal).toHaveBeenCalledTimes(1);
    expect(h.platformAccounts.credentialFor(BOB.userId, "bilibili")).toBeUndefined();
  });

  it("keeps the cookie only as ciphertext and never in a DTO", () => {
    const h = harness();
    const dto = h.platformAccounts.putCookies(LOCAL, "bilibili", COOKIE);
    expect(JSON.stringify(dto)).not.toContain("amber_test_cookie");
    expect(JSON.stringify(h.platformAccounts.list(LOCAL, NO_METHODS))).not.toContain("amber_test_cookie");
    const secret = h.db.prepare("SELECT ciphertext FROM secret").get() as { ciphertext: Buffer };
    expect(Buffer.isBuffer(secret.ciphertext)).toBe(true);
    expect(secret.ciphertext.toString("latin1")).not.toContain("amber_test_cookie");
    const stored = everyStoredValue(h);
    expect(stored).not.toContain("amber_test_cookie");
    expect(stored).not.toContain("<placeholder>");
  });

  it("stores a confirmed login as valid, creating or replacing the account, ciphertext only", async () => {
    const h = harness();
    saveConfirmed(h, LOCAL.userId, "bilibili", NETSCAPE);
    const created = accountOf(h, "bilibili");
    expect(created).toMatchObject({ status: "valid", checkedAt: expect.any(Number) });
    expect(await h.platformAccounts.credentialFor(LOCAL.userId, "bilibili")?.cookies()).not.toContain("foreign_cookie");
    expect(everyStoredValue(h)).not.toContain("amber_test_cookie");

    h.platformAccounts.putCookies(LOCAL, "youtube", "amber_test_cookie=<placeholder>");
    const youtube = accountOf(h, "youtube");
    saveConfirmed(h, LOCAL.userId, "youtube", ".youtube.com\tTRUE\t/\tTRUE\t0\tamber_new_cookie\t<placeholder>");
    expect(accountOf(h, "youtube")).toMatchObject({ id: youtube?.id, credentialRef: youtube?.credentialRef, status: "valid" });
    expect(await h.platformAccounts.credentialFor(LOCAL.userId, "youtube")?.cookies()).toContain("amber_new_cookie");
    expect(countRows(h.db, "secret")).toBe(2);
    expect(await codeOf(() => saveConfirmed(h, LOCAL.userId, "bilibili", ".example.com\tTRUE\t/\tTRUE\t0\tforeign\tx"))).toBe(
      "invalid_request.cookie_format",
    );
  });

  it("marks an existing account expired and ignores a platform without one", () => {
    const h = harness();
    saveConfirmed(h, LOCAL.userId, "bilibili", NETSCAPE);
    h.platformAccounts.markExpired(LOCAL.userId, "bilibili");
    expect(accountOf(h, "bilibili")).toMatchObject({ status: "expired", checkedAt: expect.any(Number) });
    h.platformAccounts.markExpired(LOCAL.userId, "youtube");
    h.platformAccounts.markExpired(BOB.userId, "bilibili");
    expect(countRows(h.db, "platform_account")).toBe(1);
    expect(accountOf(h, "bilibili", BOB.userId)).toBeUndefined();
  });
});

describe("PlatformAccountService.importFromBrowser", () => {
  const BROWSER_JAR = [
    "# Netscape HTTP Cookie File",
    ".youtube.com\tTRUE\t/\tTRUE\t0\tLOGIN_INFO\t<placeholder>",
    "#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t0\tamber_test_cookie\t<placeholder>",
    ".google.com\tTRUE\t/\tTRUE\t0\tforeign_cookie\t<placeholder>",
    "",
  ].join("\n");

  /** Gives the fake YouTube adapter a scripted browser export and records the browsers asked for. */
  function withBrowserExport(h: Harness, jar: string | Error = BROWSER_JAR): string[] {
    const browsers: string[] = [];
    Object.assign(h.platforms.youtube, {
      importBrowserCookies: async (browser: string, given: AbortSignal) => {
        // The request's signal, joined with the one that ends the export if the login is replaced meanwhile.
        expect(given).toBeInstanceOf(AbortSignal);
        expect(given.aborted).toBe(false);
        browsers.push(browser);
        if (jar instanceof Error) {
          throw jar;
        }
        return jar;
      },
    });
    return browsers;
  }

  it("asks the named browser, else the user's setting, else PLATFORM_COOKIE_BROWSER_DEFAULT", async () => {
    const h = harness();
    const browsers = withBrowserExport(h);
    await h.platformAccounts.importFromBrowser(LOCAL, "youtube", undefined, signal);
    h.userSettings.patch(LOCAL, { platformCookieBrowser: "edge" });
    await h.platformAccounts.importFromBrowser(LOCAL, "youtube", undefined, signal);
    await h.platformAccounts.importFromBrowser(LOCAL, "youtube", "chrome", signal);
    expect(browsers).toEqual([PLATFORM_COOKIE_BROWSER_DEFAULT, "edge", "chrome"]);
  });

  it("keeps only the platform's cookies and stores them like PUT cookies, status unknown, ciphertext only", async () => {
    const h = harness();
    withBrowserExport(h);
    saveConfirmed(h, LOCAL.userId, "youtube", ".youtube.com\tTRUE\t/\tTRUE\t0\told_cookie\t<placeholder>");
    const before = accountOf(h, "youtube");
    const dto = await h.platformAccounts.importFromBrowser(LOCAL, "youtube", "firefox", signal);
    expect(dto).toEqual({ platform: "youtube", credentialStatus: "configured", hasCredential: true, status: "unknown" });
    expect(accountOf(h, "youtube")).toMatchObject({ id: before?.id, credentialRef: before?.credentialRef, status: "unknown" });
    expect(accountOf(h, "youtube")?.checkedAt).toBeUndefined();
    const stored = await h.platformAccounts.credentialFor(LOCAL.userId, "youtube")?.cookies();
    expect(stored).toContain("LOGIN_INFO");
    expect(stored).toContain("amber_test_cookie");
    expect(stored).not.toContain("foreign_cookie");
    expect(stored).not.toContain("old_cookie");
    expect(everyStoredValue(h)).not.toContain("amber_test_cookie");
    expect(h.platforms.youtube.callsOf("checkCredential")).toEqual([]);
  });

  it("is browser_cookies_unavailable when nothing of the platform is left, and stores nothing", async () => {
    const h = harness();
    for (const jar of ["# Netscape HTTP Cookie File\n.google.com\tTRUE\t/\tTRUE\t0\tforeign_cookie\t<placeholder>\n", "# Netscape HTTP Cookie File\n"]) {
      withBrowserExport(h, jar);
      expect(await codeOf(() => h.platformAccounts.importFromBrowser(LOCAL, "youtube", "firefox", signal))).toBe("browser_cookies_unavailable");
    }
    withBrowserExport(h, amberError("browser_cookies_unavailable", "scripted"));
    expect(await codeOf(() => h.platformAccounts.importFromBrowser(LOCAL, "youtube", "firefox", signal))).toBe("browser_cookies_unavailable");
    expect(accountOf(h, "youtube")).toBeUndefined();
    expect(countRows(h.db, "secret")).toBe(0);
  });

  it("refuses a platform whose adapter cannot read a browser", async () => {
    const h = harness();
    expect((h.platforms.bilibili as PlatformSourceAdapter).importBrowserCookies).toBeUndefined();
    expect(await codeOf(() => h.platformAccounts.importFromBrowser(LOCAL, "bilibili", "firefox", signal))).toBe("not_found");
    expect(countRows(h.db, "platform_account")).toBe(0);
  });
});

describe("PlatformAccountService and concurrent login writes", () => {
  /** Holds the platform's answer to the next check until `release.open()`. */
  function heldCheck(h: Harness, verdict: "valid" | "expired") {
    const release = gate();
    h.platforms.bilibili.checkCredential = async () => {
      await release.promise;
      return verdict;
    };
    return release;
  }

  it("does not write a check's verdict over a login replaced while the platform answered, but still returns it", async () => {
    const h = harness();
    h.platformAccounts.putCookies(LOCAL, "bilibili", COOKIE);
    const release = heldCheck(h, "expired");
    const checking = h.platformAccounts.check(LOCAL, "bilibili", signal);
    h.platformAccounts.putCookies(LOCAL, "bilibili", NETSCAPE);
    release.open();
    expect(await checking).toEqual({ status: "expired" });
    expect(accountOf(h, "bilibili")).toMatchObject({ status: "unknown" });
    expect(accountOf(h, "bilibili")?.checkedAt).toBeUndefined();
  });

  it("does not bring back a login removed while the platform answered", async () => {
    const h = harness();
    h.platformAccounts.putCookies(LOCAL, "bilibili", COOKIE);
    const release = heldCheck(h, "valid");
    const checking = h.platformAccounts.check(LOCAL, "bilibili", signal);
    h.platformAccounts.delete(LOCAL, "bilibili");
    release.open();
    expect(await checking).toEqual({ status: "valid" });
    expect(accountOf(h, "bilibili")).toBeUndefined();
    expect(countRows(h.db, "secret")).toBe(0);
  });

  it("ends a login attempt of the platform when cookies are pasted, read from a browser or removed", async () => {
    const h = harness();
    Object.assign(h.platforms.youtube, { importBrowserCookies: async () => ".youtube.com\tTRUE\t/\tTRUE\t0\tLOGIN_INFO\t<placeholder>\n" });
    const cancelled: string[] = [];
    const begin = (platform: Platform, name: string) =>
      h.platformAccounts.coordinator.begin(LOCAL.userId, platform, { session: null, cancel: () => void cancelled.push(name) });
    const pasted = begin("bilibili", "pasted");
    h.platformAccounts.putCookies(LOCAL, "bilibili", COOKIE);
    const read = begin("youtube", "read");
    await h.platformAccounts.importFromBrowser(LOCAL, "youtube", "firefox", signal);
    const removed = begin("bilibili", "removed");
    h.platformAccounts.delete(LOCAL, "bilibili");
    expect(cancelled).toEqual(["pasted", "read", "removed"]);
    for (const ticket of [pasted, read, removed]) {
      expect(h.platformAccounts.saveAttemptLogin(ticket, NETSCAPE.replaceAll(".bilibili.com", ticket.platform === "youtube" ? ".youtube.com" : ".bilibili.com"), "valid")).toBe(false);
    }
    expect(accountOf(h, "bilibili")).toBeUndefined();
    expect(accountOf(h, "youtube")).toMatchObject({ status: "unknown" });
  });

  it("stores an attempt's login as valid or not yet confirmed while its ticket is current", () => {
    const h = harness();
    const ticket = h.platformAccounts.coordinator.begin(LOCAL.userId, "bilibili", { session: null, cancel: () => undefined });
    expect(h.platformAccounts.saveAttemptLogin(ticket, NETSCAPE, "unknown")).toBe(true);
    expect(accountOf(h, "bilibili")).toMatchObject({ status: "unknown" });
    expect(accountOf(h, "bilibili")?.checkedAt).toBeUndefined();
    expect(saveConfirmed(h, LOCAL.userId, "bilibili", NETSCAPE)).toBe(true);
    expect(accountOf(h, "bilibili")).toMatchObject({ status: "valid", checkedAt: expect.any(Number) });
  });
});

describe("PlatformAccountService.confirmCookies", () => {
  it("refuses unknown where the candidate cookies prove nothing by themselves, and only there", async () => {
    const h = harness();
    const accounts = new PlatformAccountService({ repository: h.repository, secrets: h.secrets, platforms: new PlatformRegistry([h.platforms.bilibili, h.platforms.youtube, h.platforms.xiaohongshu, h.platforms.douyin]), confirmRequiresValid: ["xiaohongshu"], newId: h.newId });
    accounts.putCookies(LOCAL, "xiaohongshu", "Cookie: amber_web_session=<old-placeholder>");
    const before = accountOf(h, "xiaohongshu");
    const stored = await accounts.credentialFor(LOCAL.userId, "xiaohongshu")?.cookies();
    h.platforms.xiaohongshu.credentialStatus = "unknown";
    expect(await codeOf(() => accounts.confirmCookies(LOCAL, "xiaohongshu", "Cookie: amber_web_session=<placeholder>", signal))).toBe("conflict.login_not_confirmed");
    expect(accountOf(h, "xiaohongshu")).toEqual(before);
    expect(await accounts.credentialFor(LOCAL.userId, "xiaohongshu")?.cookies()).toBe(stored);
    h.platforms.xiaohongshu.credentialStatus = "valid";
    expect(await accounts.confirmCookies(LOCAL, "xiaohongshu", "Cookie: amber_web_session=<placeholder>", signal)).toMatchObject({ status: "valid" });

    h.platforms.bilibili.credentialStatus = "unknown";
    expect(await accounts.confirmCookies(LOCAL, "bilibili", COOKIE, signal)).toMatchObject({ hasCredential: true, status: "unknown" });
  });

  it("stores a login the platform confirms as valid, and one it cannot judge right now as unknown", async () => {
    const h = harness();
    h.platforms.xiaohongshu.credentialStatus = "valid";
    const xhs = "Cookie: amber_web_session=<placeholder>";
    expect(await h.platformAccounts.confirmCookies(LOCAL, "xiaohongshu", xhs, signal)).toMatchObject({ hasCredential: true, status: "valid", checkedAt: expect.any(Number) });
    h.platforms.xiaohongshu.credentialStatus = "unknown";
    expect(await h.platformAccounts.confirmCookies(LOCAL, "xiaohongshu", xhs, signal)).toEqual({
      platform: "xiaohongshu",
      credentialStatus: "configured",
      hasCredential: true,
      status: "unknown",
    });
    // The platform was asked about the filtered, canonical cookies.
    expect(h.platforms.xiaohongshu.callsOf("checkCredential")).toHaveLength(2);
  });

  it("stores nothing and keeps the existing login when the platform treats the cookies as not logged in", async () => {
    const h = harness();
    saveConfirmed(h, LOCAL.userId, "bilibili", NETSCAPE);
    const before = accountOf(h, "bilibili");
    const revealBefore = await h.platformAccounts.credentialFor(LOCAL.userId, "bilibili")?.cookies();
    const pending = h.platformAccounts.coordinator.begin(LOCAL.userId, "bilibili", { session: null, cancel: () => undefined });
    h.platforms.bilibili.credentialStatus = "expired";
    expect(await codeOf(() => h.platformAccounts.confirmCookies(LOCAL, "bilibili", "amber_candidate=<placeholder>", signal))).toBe("conflict.login_not_confirmed");
    expect(accountOf(h, "bilibili")).toEqual(before);
    expect(await h.platformAccounts.credentialFor(LOCAL.userId, "bilibili")?.cookies()).toBe(revealBefore);
    // The confirmation took the pair over when it started, whatever the platform then said.
    expect(h.platformAccounts.coordinator.isCurrent(pending)).toBe(false);
    expect(await codeOf(() => h.platformAccounts.confirmCookies(LOCAL, "bilibili", NETSCAPE.replaceAll("bilibili", "example"), signal))).toBe("invalid_request.cookie_format");
  });
});

describe("PlatformAccountService writes that wait on something outside", () => {
  /** Holds the platform's verdict, or the browser's export, until `release()`. */
  function holdCheck(h: Harness, verdict: "valid" | "unknown" = "valid") {
    const release = gate();
    let asked = false;
    h.platforms.bilibili.checkCredential = async () => {
      asked = true;
      await release.promise;
      return verdict;
    };
    return { release: () => release.open(), asked: () => asked };
  }
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  it("does not bring back a login removed while the platform was confirming the candidate", async () => {
    const h = harness();
    h.platformAccounts.putCookies(LOCAL, "bilibili", COOKIE);
    const held = holdCheck(h);
    const confirming = h.platformAccounts.confirmCookies(LOCAL, "bilibili", NETSCAPE, signal);
    await flush();
    expect(held.asked()).toBe(true);
    h.platformAccounts.delete(LOCAL, "bilibili");
    held.release();
    expect(await codeOf(() => confirming)).toBe("conflict");
    expect(accountOf(h, "bilibili")).toBeUndefined();
    expect(countRows(h.db, "secret")).toBe(0);
  });

  it("stores nothing for a user suspended, or a session ended, while the platform was confirming", async () => {
    const h = harness();
    const suspended = holdCheck(h);
    const confirming = h.platformAccounts.confirmCookies(LOCAL, "bilibili", NETSCAPE, signal);
    await flush();
    h.platformAccounts.coordinator.cancelOwner(LOCAL.userId);
    suspended.release();
    expect(await codeOf(() => confirming)).toBe("conflict");
    expect(accountOf(h, "bilibili")).toBeUndefined();

    let valid = true;
    const ended = holdCheck(h);
    const withSession = h.platformAccounts.confirmCookies(LOCAL, "bilibili", NETSCAPE, signal, { valid: () => valid });
    await flush();
    valid = false;
    ended.release();
    expect(await codeOf(() => withSession)).toBe("conflict");
    expect(accountOf(h, "bilibili")).toBeUndefined();
  });

  it("stores nothing read from a browser when every credential was reset during the export", async () => {
    const h = harness();
    const release = gate();
    let exporting = false;
    Object.assign(h.platforms.youtube, {
      importBrowserCookies: async () => {
        exporting = true;
        await release.promise;
        return ".youtube.com\tTRUE\t/\tTRUE\t0\tLOGIN_INFO\t<placeholder>\n";
      },
    });
    const importing = h.platformAccounts.importFromBrowser(LOCAL, "youtube", "firefox", signal);
    await flush();
    expect(exporting).toBe(true);
    h.repository.withTransaction((scope) => scope.platformAccounts.deleteAll());
    h.platformAccounts.coordinator.cancelAll();
    release.open();
    expect(await codeOf(() => importing)).toBe("conflict");
    expect(accountOf(h, "youtube")).toBeUndefined();
    expect(countRows(h.db, "secret")).toBe(0);
  });

  it("ends a login attempt of the platform in progress when a confirmation starts, and the later write wins", async () => {
    const h = harness();
    const cancelled: string[] = [];
    const attempt = h.platformAccounts.coordinator.begin(LOCAL.userId, "bilibili", { session: null, cancel: () => void cancelled.push("attempt") });
    expect(await h.platformAccounts.confirmCookies(LOCAL, "bilibili", NETSCAPE, signal)).toMatchObject({ status: "valid" });
    expect(cancelled).toEqual(["attempt"]);
    expect(h.platformAccounts.saveAttemptLogin(attempt, NETSCAPE, "valid")).toBe(false);
  });
});
