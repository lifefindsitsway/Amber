import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { chromiumTimeToUnixMs, filterNetscapeCookies, PROFILE_COOKIE_STORE, readCookieMeta } from "../../../../src/server/adapters/host-browser/cookie-store.ts";
import type { Logger, LogFields } from "../../../../src/server/ports/logger.ts";
import { decryptBasicTextCookie, encryptBasicTextCookie, toChromiumTime, writeChromiumCookieStore } from "../../../fixtures/host-browser/chrome-profile.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function profile(): string {
  const dir = mkdtempSync(join(tmpdir(), "amber-host-cookies-"));
  dirs.push(dir);
  return dir;
}

function recordingLogger(lines: Array<{ message: string; fields?: LogFields }>): Logger {
  const logger: Logger = {
    debug: (message, fields) => void lines.push({ message, ...(fields === undefined ? {} : { fields }) }),
    info: (message, fields) => void lines.push({ message, ...(fields === undefined ? {} : { fields }) }),
    warn: (message, fields) => void lines.push({ message, ...(fields === undefined ? {} : { fields }) }),
    error: (message, fields) => void lines.push({ message, ...(fields === undefined ? {} : { fields }) }),
    child: () => logger,
  };
  return logger;
}

const HOUR_MS = 3_600_000;

describe("chromiumTimeToUnixMs", () => {
  it("converts microseconds since 1601 to Unix ms and treats 0 as a session cookie", () => {
    // A value Chrome 156 wrote for a cookie set at 2026-11-29T12:19:41.187Z with Max-Age=3600.
    expect(chromiumTimeToUnixMs(13440431981187134n)).toBe(Date.parse("2026-11-29T13:19:41.187Z"));
    expect(chromiumTimeToUnixMs(0n)).toBeUndefined();
    expect(chromiumTimeToUnixMs(toChromiumTime(1_800_000_000_000))).toBe(1_800_000_000_000);
  });
});

describe("readCookieMeta", () => {
  it("is empty while the profile has no cookie store", async () => {
    expect(await readCookieMeta(profile(), [".bilibili.com"], recordingLogger([]))).toEqual([]);
  });

  it("returns names, hosts, ciphertext digests and expiry of the matching hosts only", async () => {
    const dir = profile();
    const expiresAt = Date.now() + HOUR_MS;
    writeChromiumCookieStore(join(dir, PROFILE_COOKIE_STORE), [
      { host: ".bilibili.com", name: "SESSDATA", value: "fixture-sess", expiresAt },
      { host: "bilibili.com", name: "bare", value: "fixture-bare", expiresAt },
      { host: "passport.bilibili.com", name: "sub", value: "fixture-sub" },
      { host: ".evilbilibili.com", name: "evil", value: "fixture-evil", expiresAt },
      { host: ".example.com", name: "other", value: "fixture-other", expiresAt },
    ]);
    const meta = await readCookieMeta(dir, [".bilibili.com"], recordingLogger([]));
    expect(meta.map((cookie) => `${cookie.host} ${cookie.name}`).sort()).toEqual([".bilibili.com SESSDATA", "bilibili.com bare", "passport.bilibili.com sub"]);
    const sess = meta.find((cookie) => cookie.name === "SESSDATA");
    expect(sess?.expiresAt).toBe(Math.trunc(expiresAt));
    expect(sess?.cipherDigest).toBe(createHash("sha256").update(encryptBasicTextCookie(".bilibili.com", "fixture-sess")).digest("hex"));
    // A session cookie has no expiry; no value or plaintext ever appears.
    expect(meta.find((cookie) => cookie.name === "sub")).not.toHaveProperty("expiresAt");
    expect(JSON.stringify(meta)).not.toContain("fixture-");
    // The private copy is gone again.
    expect(readdirSync(dir).filter((name) => name.startsWith("amber-cookies-"))).toEqual([]);
    // The undotted domain matches the same hosts.
    expect((await readCookieMeta(dir, ["bilibili.com"], recordingLogger([]))).length).toBe(3);
  });

  it("changes the digest when the ciphertext changes", async () => {
    const dir = profile();
    const store = join(dir, PROFILE_COOKIE_STORE);
    writeChromiumCookieStore(store, [{ host: ".xiaohongshu.com", name: "web_session", value: "fixture-visitor" }]);
    const [before] = await readCookieMeta(dir, [".xiaohongshu.com"], recordingLogger([]));
    writeChromiumCookieStore(store, [{ host: ".xiaohongshu.com", name: "web_session", value: "fixture-logged-in" }], { template: store });
    const after = await readCookieMeta(dir, [".xiaohongshu.com"], recordingLogger([]));
    expect(after).toHaveLength(1);
    expect(after[0]?.cipherDigest).not.toBe(before?.cipherDigest);
  });

  it("returns [] for a garbled store and logs no content", async () => {
    const dir = profile();
    const store = join(dir, PROFILE_COOKIE_STORE);
    writeChromiumCookieStore(store, []);
    writeFileSync(store, "fixture-garbage-not-sqlite".repeat(100));
    const lines: Array<{ message: string; fields?: LogFields }> = [];
    expect(await readCookieMeta(dir, [".bilibili.com"], recordingLogger(lines))).toEqual([]);
    expect(lines.map((line) => line.message)).toEqual(["host_browser.cookie_store_unreadable"]);
    expect(JSON.stringify(lines)).not.toContain("fixture-garbage");
    expect(readdirSync(dir).filter((name) => name.startsWith("amber-cookies-"))).toEqual([]);
  });

  it("returns [] while a commit is in flight (hot journal) instead of reading torn pages", async () => {
    const dir = profile();
    const store = join(dir, PROFILE_COOKIE_STORE);
    writeChromiumCookieStore(store, [{ host: ".bilibili.com", name: "SESSDATA", value: "fixture-sess" }]);
    // A hot rollback journal: a valid journal header for this database, as SQLite writes it
    // before changing pages. Built by interrupting a real transaction.
    const db = new Database(store);
    db.pragma("journal_mode = DELETE");
    db.pragma("cache_size = 1");
    db.exec("BEGIN");
    db.exec("UPDATE cookies SET name = 'renamed'");
    // Spill the change to the file so the journal is hot.
    db.exec(`CREATE TABLE filler(x); INSERT INTO filler SELECT randomblob(4096) FROM (WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 64) SELECT i FROM n)`);
    const lines: Array<{ message: string; fields?: LogFields }> = [];
    const meta = await readCookieMeta(dir, [".bilibili.com"], recordingLogger(lines));
    db.exec("ROLLBACK");
    db.close();
    expect(meta).toEqual([]);
    expect(lines).toEqual([{ message: "host_browser.cookie_store_unreadable", fields: { code: "SQLITE_READONLY_ROLLBACK" } }]);
    // Once the commit is over the store reads normally again.
    expect(await readCookieMeta(dir, [".bilibili.com"], recordingLogger([]))).toHaveLength(1);
  });
});

describe("filterNetscapeCookies", () => {
  const text = [
    "# Netscape HTTP Cookie File",
    "# This file is generated by yt-dlp.  Do not edit.",
    "",
    ".bilibili.com\tTRUE\t/\tFALSE\t1800000000\tSESSDATA\tfixture-sess",
    "#HttpOnly_.bilibili.com\tTRUE\t/\tTRUE\t1800000000\tbili_jct\tfixture-jct",
    "passport.bilibili.com\tFALSE\t/\tFALSE\t0\tempty\t",
    ".evilbilibili.com\tTRUE\t/\tFALSE\t1800000000\tevil\tfixture-evil",
    ".example.com\tTRUE\t/\tFALSE\t1800000000\tother\tfixture-other",
    "malformed line",
  ].join("\n");

  it("keeps the header and the lines of the domains, http-only ones and empty values included", () => {
    expect(filterNetscapeCookies(text, [".bilibili.com"])).toBe(
      [
        "# Netscape HTTP Cookie File",
        ".bilibili.com\tTRUE\t/\tFALSE\t1800000000\tSESSDATA\tfixture-sess",
        "#HttpOnly_.bilibili.com\tTRUE\t/\tTRUE\t1800000000\tbili_jct\tfixture-jct",
        "passport.bilibili.com\tFALSE\t/\tFALSE\t0\tempty\t",
        "",
      ].join("\n"),
    );
  });

  it("is undefined when no line of the domains is left", () => {
    expect(filterNetscapeCookies(text, [".xiaohongshu.com"])).toBeUndefined();
    expect(filterNetscapeCookies("# Netscape HTTP Cookie File\n", [".bilibili.com"])).toBeUndefined();
  });
});

describe("chrome-profile fixture", () => {
  it("round-trips a value through the basic-text scheme and checks the host digest", () => {
    const encrypted = encryptBasicTextCookie(".youtube.com", "fixture-value");
    expect(encrypted.subarray(0, 3).toString()).toBe("v10");
    expect(decryptBasicTextCookie(".youtube.com", encrypted)).toBe("fixture-value");
    expect(() => decryptBasicTextCookie(".example.com", encrypted)).toThrow(/host digest/);
  });
});
