import { copyFileSync, mkdirSync } from "node:fs";
import { createCipheriv, createDecipheriv, createHash, pbkdf2Sync } from "node:crypto";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";

/**
 * Chromium cookie stores for tests, in the on-disk format of Chrome 156 on Linux with the
 * basic password store (`--password-store=basic`, or no desktop keyring): values are
 * AES-128-CBC encrypted with the fixed "peanuts" key, prefixed `v10`, and since store
 * version 24 the plaintext starts with the SHA-256 of the cookie's host. A store made here
 * reads like one the browser wrote, for Amber's metadata reader and for yt-dlp's
 * `--cookies-from-browser chrome` / `chrome+basictext:<profile>` alike.
 */

/** The schema of a Chrome 156 `Default/Cookies` store, as the browser creates it. */
const SCHEMA = [
  "CREATE TABLE meta(key LONGVARCHAR NOT NULL UNIQUE PRIMARY KEY, value LONGVARCHAR)",
  "CREATE TABLE cookies(creation_utc INTEGER NOT NULL,host_key TEXT NOT NULL,top_frame_site_key TEXT NOT NULL,name TEXT NOT NULL,value TEXT NOT NULL,encrypted_value BLOB NOT NULL,path TEXT NOT NULL,expires_utc INTEGER NOT NULL,is_secure INTEGER NOT NULL,is_httponly INTEGER NOT NULL,last_access_utc INTEGER NOT NULL,has_expires INTEGER NOT NULL,is_persistent INTEGER NOT NULL,priority INTEGER NOT NULL,samesite INTEGER NOT NULL,source_scheme INTEGER NOT NULL,source_port INTEGER NOT NULL,last_update_utc INTEGER NOT NULL,source_type INTEGER NOT NULL,has_cross_site_ancestor INTEGER NOT NULL)",
  "CREATE UNIQUE INDEX cookies_unique_index ON cookies(host_key, top_frame_site_key, has_cross_site_ancestor, name, path, source_scheme, source_port)",
  "INSERT INTO meta(key, value) VALUES ('mmap_status', '-1'), ('version', '24'), ('last_compatible_version', '24')",
];

const BASIC_KEY = pbkdf2Sync("peanuts", "saltysalt", 1, 16, "sha1");
const IV = Buffer.alloc(16, " ");
const VERSION_PREFIX = "v10";
const CHROMIUM_EPOCH_OFFSET_US = 11_644_473_600_000_000n;

export interface FixtureCookie {
  host: string;
  name: string;
  value: string;
  /** Unix ms; absent makes a session cookie. */
  expiresAt?: number;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
}

/** Microseconds since 1601-01-01, Chromium's time base. */
export function toChromiumTime(unixMs: number): bigint {
  return BigInt(Math.trunc(unixMs)) * 1000n + CHROMIUM_EPOCH_OFFSET_US;
}

export function encryptBasicTextCookie(host: string, value: string): Buffer {
  const cipher = createCipheriv("aes-128-cbc", BASIC_KEY, IV);
  const plain = Buffer.concat([createHash("sha256").update(host).digest(), Buffer.from(value, "utf8")]);
  return Buffer.concat([Buffer.from(VERSION_PREFIX), cipher.update(plain), cipher.final()]);
}

/** Inverse of `encryptBasicTextCookie`; checks the host digest the browser put in front. */
export function decryptBasicTextCookie(host: string, encrypted: Buffer): string {
  if (encrypted.subarray(0, VERSION_PREFIX.length).toString() !== VERSION_PREFIX) {
    throw new Error("not a v10 cookie");
  }
  const decipher = createDecipheriv("aes-128-cbc", BASIC_KEY, IV);
  const plain = Buffer.concat([decipher.update(encrypted.subarray(VERSION_PREFIX.length)), decipher.final()]);
  if (!plain.subarray(0, 32).equals(createHash("sha256").update(host).digest())) {
    throw new Error("host digest mismatch");
  }
  return plain.subarray(32).toString("utf8");
}

/**
 * Writes `cookies` into the store at `file`: a copy of `template` (a store a real browser
 * wrote) when given, a new store otherwise. Rows with the same host, name and path are replaced.
 */
export function writeChromiumCookieStore(file: string, cookies: readonly FixtureCookie[], options: { template?: string } = {}): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  if (options.template !== undefined) {
    copyFileSync(options.template, file);
  }
  const db = new Database(file);
  try {
    if (options.template === undefined) {
      for (const statement of SCHEMA) {
        db.exec(statement);
      }
    }
    const now = toChromiumTime(Date.now());
    const insert = db.prepare(
      `INSERT OR REPLACE INTO cookies (creation_utc, host_key, top_frame_site_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly,
         last_access_utc, has_expires, is_persistent, priority, samesite, source_scheme, source_port, last_update_utc, source_type, has_cross_site_ancestor)
       VALUES (?, ?, '', ?, '', ?, ?, ?, ?, ?, ?, ?, ?, 1, -1, 2, 443, ?, 1, 0)`,
    );
    for (const cookie of cookies) {
      const persistent = cookie.expiresAt !== undefined;
      insert.run(
        now,
        cookie.host,
        cookie.name,
        encryptBasicTextCookie(cookie.host, cookie.value),
        cookie.path ?? "/",
        persistent ? toChromiumTime(cookie.expiresAt as number) : 0n,
        cookie.secure === true ? 1 : 0,
        cookie.httpOnly === true ? 1 : 0,
        now,
        persistent ? 1 : 0,
        persistent ? 1 : 0,
        now,
      );
    }
  } finally {
    db.close();
  }
}

/** The default Chrome profile of a user whose home is `home`: `<home>/.config/google-chrome/Default/Cookies`. */
export function chromeHomeCookieStore(home: string): string {
  return join(home, ".config", "google-chrome", "Default", "Cookies");
}

/** A home directory whose default Chrome profile holds `cookies`; returns the store path. */
export function writeChromeHomeFixture(home: string, cookies: readonly FixtureCookie[], options: { template?: string } = {}): string {
  const file = chromeHomeCookieStore(home);
  writeChromiumCookieStore(file, cookies, options);
  return file;
}
