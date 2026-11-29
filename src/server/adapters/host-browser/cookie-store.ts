import { createHash, randomBytes } from "node:crypto";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import Database from "better-sqlite3";
import { HOST_BROWSER_LOGIN_POLL_MS } from "../../../shared/defaults.ts";
import { BYTES_PER_MB } from "../../../shared/units.ts";
import { cookieDomainMatches } from "../../domain/platform-cookie.ts";
import type { HostCookieMeta } from "../../ports/host-browser.ts";
import type { Logger } from "../../ports/logger.ts";

/** Where a Chromium profile keeps the cookies of its default browsing profile. */
export const PROFILE_COOKIE_STORE = join("Default", "Cookies");
/** Rollback journal and write-ahead log that may hold the store's latest pages. */
const STORE_SIDE_FILES = ["-journal", "-wal"] as const;

/**
 * Bound on a cookie store that is copied and opened. A fresh profile used for one login
 * holds a few hundred cookies, tens of KiB; anything near this size is not such a profile,
 * and the bound keeps a poll from copying an arbitrarily large file.
 */
const COOKIE_STORE_MAX_BYTES = 16 * BYTES_PER_MB;

/** Chromium stores times as microseconds since 1601-01-01 UTC. */
const CHROMIUM_EPOCH_OFFSET_US = 11_644_473_600_000_000n;
const MICROSECONDS_PER_MS = 1000n;

const NETSCAPE_HEADER = "# Netscape HTTP Cookie File";
const HTTP_ONLY_PREFIX = "#HttpOnly_";
const NETSCAPE_FIELDS = 7;

interface CookieRow {
  host_key: string;
  name: string;
  encrypted_value: Buffer | null;
  expires_utc: bigint;
}

/** Unix ms of a Chromium `expires_utc`; `undefined` for 0, which marks a session cookie. */
export function chromiumTimeToUnixMs(value: bigint): number | undefined {
  if (value <= 0n) {
    return undefined;
  }
  return Number((value - CHROMIUM_EPOCH_OFFSET_US) / MICROSECONDS_PER_MS);
}

/** Copies a store file into `target`, refusing one over the size bound or slower than a poll. */
async function copyBounded(source: string, target: string, signal: AbortSignal): Promise<boolean> {
  const info = await stat(source).catch(() => undefined);
  if (info === undefined || !info.isFile() || info.size > COOKIE_STORE_MAX_BYTES) {
    return false;
  }
  const bytes = await readFile(source, { signal });
  // The file may have grown between stat and read.
  if (bytes.length > COOKIE_STORE_MAX_BYTES) {
    return false;
  }
  await writeFile(target, bytes, { mode: 0o600, flag: "wx", signal });
  return true;
}

/**
 * The cookies of `domains` in the profile's on-disk store, read from a private copy: the
 * browser keeps writing the original, and a read-only open of the original could still take
 * locks the browser then waits on. The copy lives inside the profile directory, so it is as
 * private as the profile and goes away with it. Values stay encrypted; only a digest of the
 * ciphertext leaves. A store that is absent, too large, mid-commit (a hot journal cannot be
 * rolled back read-only) or unreadable yields `[]`; the next poll reads it again.
 */
export async function readCookieMeta(profileDir: string, domains: readonly string[], logger: Logger): Promise<HostCookieMeta[]> {
  const source = join(profileDir, PROFILE_COOKIE_STORE);
  const copy = join(profileDir, `amber-cookies-${randomBytes(8).toString("hex")}.sqlite`);
  const signal = AbortSignal.timeout(HOST_BROWSER_LOGIN_POLL_MS);
  try {
    if (!(await copyBounded(source, copy, signal))) {
      return [];
    }
    for (const suffix of STORE_SIDE_FILES) {
      await copyBounded(`${source}${suffix}`, `${copy}${suffix}`, signal);
    }
    const db = new Database(copy, { readonly: true, fileMustExist: true });
    try {
      const rows = db
        .prepare("SELECT host_key, name, encrypted_value, expires_utc FROM cookies")
        .safeIntegers(true)
        .all() as CookieRow[];
      return rows
        .filter((row) => cookieDomainMatches(row.host_key, domains))
        .map((row) => {
          const expiresAt = chromiumTimeToUnixMs(BigInt(row.expires_utc));
          return {
            name: row.name,
            host: row.host_key,
            cipherDigest: createHash("sha256")
              .update(row.encrypted_value ?? Buffer.alloc(0))
              .digest("hex"),
            ...(expiresAt === undefined ? {} : { expiresAt }),
          };
        });
    } finally {
      db.close();
    }
  } catch (error) {
    // The error of a garbled store or a timed-out copy carries no cookie content; the code is enough.
    logger.debug("host_browser.cookie_store_unreadable", { code: (error as { code?: unknown }).code ?? "unknown" });
    return [];
  } finally {
    await Promise.all([copy, ...STORE_SIDE_FILES.map((suffix) => `${copy}${suffix}`)].map((path) => rm(path, { force: true })));
  }
}

/**
 * Keeps the cookies.txt lines whose domain lies within `domains` (http-only lines included),
 * under the Netscape header; `undefined` when none is left.
 */
export function filterNetscapeCookies(text: string, domains: readonly string[]): string | undefined {
  const kept: string[] = [];
  // Lines are kept verbatim: trimming would drop the tab before an empty value.
  for (const line of text.split(/\r\n|\r|\n/)) {
    if (line.trim() === "" || (line.startsWith("#") && !line.startsWith(HTTP_ONLY_PREFIX))) {
      continue;
    }
    const fields = line.split("\t");
    const first = fields[0] ?? "";
    const domain = first.startsWith(HTTP_ONLY_PREFIX) ? first.slice(HTTP_ONLY_PREFIX.length) : first;
    if (fields.length === NETSCAPE_FIELDS && domain !== "" && cookieDomainMatches(domain, domains)) {
      kept.push(line);
    }
  }
  return kept.length === 0 ? undefined : `${NETSCAPE_HEADER}\n${kept.join("\n")}\n`;
}
