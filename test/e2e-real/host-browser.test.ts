import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { monotonicFactory } from "ulid";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHostBrowser } from "../../src/server/adapters/host-browser/index.ts";
import { YOUTUBE_EXTRACTORS } from "../../src/server/adapters/platform/youtube/index.ts";
import { YtDlp } from "../../src/server/adapters/platform/yt-dlp.ts";
import { NodeProcessRunner } from "../../src/server/adapters/process-runner/node-process-runner.ts";
import { canonicalPlatformCookies } from "../../src/server/domain/platform-cookie.ts";
import type { Logger } from "../../src/server/ports/logger.ts";
import { PLATFORM_METADATA_TIMEOUT_MS } from "../../src/shared/defaults.ts";
import { toolsBinDir } from "../fixtures/tools.ts";
import { decryptBasicTextCookie, writeChromeHomeFixture, type FixtureCookie } from "../fixtures/host-browser/chrome-profile.ts";

/**
 * The host browser against the real Chrome / Chromium / Edge on PATH and the pinned yt-dlp.
 * Runs only with `AMBER_E2E_HOST_BROWSER=1` on Linux with a display; a window opens for
 * about a minute. Every page is served from 127.0.0.1 by this test, so no request leaves
 * the machine, and every cookie is a random fixture value.
 *
 * The page reports `navigator.webdriver`, sets a cookie, waits for the browser's periodic
 * write to disk, then sets a second one and closes its own window, the last one, as a user
 * closing it would (a page may close a window whose history holds only that page). The
 * browser then exits normally and writes what it had not written yet.
 */

const enabled = process.env["AMBER_E2E_HOST_BROWSER"] === "1";
/** Chrome writes cookies in batches about every 30 s; this leaves room on a loaded machine. */
const RUNNING_FLUSH_WAIT_MS = 90_000;
const EXIT_WAIT_MS = 30_000;
/** A cold browser start on a loaded machine (the full suite running alongside) can take a while. */
const PAGE_WAIT_MS = 60_000;
const TEST_TIMEOUT_MS = 240_000;
const HOUR_S = 3600;

const silentLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => silentLogger,
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function until<T>(read: () => Promise<T | undefined> | T | undefined, timeoutMs: number, what: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(500);
  }
}

interface ProcInfo {
  pid: number;
  pgid: number;
  /** NUL-separated arguments joined with spaces: Chrome rewrites its main process's arguments into one string. */
  cmdline: string;
}

function processes(): ProcInfo[] {
  const result: ProcInfo[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (fields[0] === "Z") continue;
      result.push({ pid: Number(name), pgid: Number(fields[2]), cmdline: readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0").filter(Boolean).join(" ") });
    } catch {
      // Gone while listing.
    }
  }
  return result;
}

function args(pid: number): string[] {
  return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
}

/**
 * Every entry under `dir` with its modification time and size; read only, nothing there is
 * touched. A browser of the user's own running at the same time could change these too.
 */
function listing(dir: string): Map<string, string> {
  const entries = new Map<string, string>();
  if (!existsSync(dir)) return entries;
  for (const name of readdirSync(dir, { recursive: true }) as string[]) {
    try {
      const info = lstatSync(join(dir, name));
      entries.set(name, `${info.mtimeMs}:${info.size}`);
    } catch {
      // Gone while listing.
    }
  }
  return entries;
}

function changed(before: Map<string, string>, after: Map<string, string>): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].filter((name) => before.get(name) !== after.get(name)).sort();
}

function environNames(pid: number): string[] {
  return readFileSync(`/proc/${pid}/environ`, "utf8")
    .split("\0")
    .filter(Boolean)
    .map((entry) => entry.slice(0, entry.indexOf("=")));
}

describe.skipIf(!enabled)("host browser with the real browser and yt-dlp", () => {
  const scratch = mkdtempSync(join(tmpdir(), "amber-host-real-"));
  const loginValue = randomBytes(12).toString("hex");
  const lateValue = randomBytes(12).toString("hex");
  const reports: URLSearchParams[] = [];
  let command = "wait";
  let server: Server;
  let origin = "";
  const ytDlp = (home: string) =>
    new YtDlp({ runner: new NodeProcessRunner(), binDir: toolsBinDir(["yt-dlp"]), dataDir: join(scratch, "data"), env: { HOME: home } });

  beforeAll(async () => {
    server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/") {
        response.writeHead(200, { "content-type": "text/html", "set-cookie": `fixture_login=${loginValue}; Max-Age=${HOUR_S}; Path=/` });
        response.end(`<!doctype html><title>fixture</title><script>
          fetch("/report?webdriver=" + String(navigator.webdriver) + "&history=" + history.length);
          function poll() {
            fetch("/command").then((r) => r.text()).then((c) => {
              if (c === "late-close") fetch("/late").then(() => window.close());
              else setTimeout(poll, 300);
            }, () => setTimeout(poll, 300));
          }
          poll();
        </script>`);
      } else if (url.pathname === "/idle") {
        response.writeHead(200, { "content-type": "text/html" });
        response.end("<!doctype html><title>idle</title>");
      } else if (url.pathname === "/report") {
        reports.push(url.searchParams);
        response.end("ok");
      } else if (url.pathname === "/command") {
        response.end(command);
      } else if (url.pathname === "/late") {
        response.writeHead(200, { "set-cookie": `fixture_late=${lateValue}; Max-Age=${HOUR_S}; Path=/` });
        response.end("ok");
      } else {
        response.writeHead(404);
        response.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(scratch, { recursive: true, force: true });
  });

  it(
    "opens a plain window, sees cookies after the batch write and after a normal exit, and leaves nothing behind",
    async () => {
      const rootDir = join(scratch, "data", "tmp", "host-browser");
      const browser = createHostBrowser({
        rootDir,
        env: process.env,
        exportProfileCookies: (profileDir, signal) =>
          ytDlp(join(scratch, "export-home")).dumpBrowserCookies({
            browser: `chrome+basictext:${profileDir}`,
            extractors: YOUTUBE_EXTRACTORS,
            signal,
            timeoutMs: PLATFORM_METADATA_TIMEOUT_MS,
          }),
        logger: silentLogger,
      });
      mkdirSync(join(scratch, "export-home"));
      // The user's own Chrome configuration, cache and NSS store; the login window must not write there.
      const home = process.env["HOME"] ?? "";
      const userDirs = [join(home, ".config", "google-chrome"), join(home, ".cache", "google-chrome"), join(home, ".pki")];
      const before = userDirs.map((dir) => listing(dir));
      expect(browser.availability()).toEqual({ ok: true });
      const attemptId = monotonicFactory()();
      const profileDir = join(rootDir, attemptId);
      const session = await browser.open(attemptId, `${origin}/`);
      const helpers = new Set<number>();
      try {
        expect(statSync(profileDir).mode & 0o777).toBe(0o700);
        const report = await until(() => reports[0], PAGE_WAIT_MS, "the page");
        expect(report.get("webdriver")).toBe("false");
        expect(report.get("history")).toBe("1");

        const leader = processes().find((info) => info.pid === info.pgid && info.cmdline.includes(`--user-data-dir=${profileDir}`));
        expect(leader).toBeDefined();
        const group = processes().filter((info) => info.pgid === leader?.pid);
        expect(group.length).toBeGreaterThan(1);
        for (const member of group) {
          expect(member.cmdline).not.toMatch(/(^| )--(remote-debugging|enable-automation|headless|no-sandbox)/);
        }
        expect(environNames(leader?.pid ?? 0).some((name) => name.startsWith("AMBER_"))).toBe(false);
        // Chrome's crash handlers detach into sessions of their own, outside the group; they
        // must still end with the browser.
        for (const member of group) {
          for (const match of member.cmdline.matchAll(/--crashpad-handler-pid=(\d+)/g)) helpers.add(Number(match[1]));
        }
        for (const member of group) helpers.add(member.pid);
        // The crash handler keeps its database in the profile's own XDG config directory.
        const crashHandlers = [...helpers].filter((pid) => existsSync(`/proc/${pid}/cmdline`) && args(pid)[0]?.endsWith("chrome_crashpad_handler"));
        expect(crashHandlers.length).toBeGreaterThan(0);
        for (const pid of crashHandlers) {
          const database = args(pid).find((arg) => arg.startsWith("--database="));
          expect(database).toBe(`--database=${join(profileDir, "xdg-config", "google-chrome", "Crash Reports")}`);
        }

        // While running: the cookie shows up once the browser's batch write happens.
        const opened = Date.now();
        const written = await until(
          async () => (await session.cookieSnapshot(["127.0.0.1"])).find((cookie) => cookie.name === "fixture_login"),
          RUNNING_FLUSH_WAIT_MS,
          "the batch write",
        );
        process.stderr.write(`host browser: cookie on disk ${Math.round((Date.now() - opened) / 1000)} s after the page loaded\n`);
        expect(session.hasExited()).toBe(false);
        expect(written.host).toBe("127.0.0.1");
        expect(written.cipherDigest).toMatch(/^[0-9a-f]{64}$/);
        expect(Math.abs((written.expiresAt ?? 0) - (Date.now() + HOUR_S * 1000))).toBeLessThan(5 * 60_000);
        const running = await session.exportCookies(["127.0.0.1"], new AbortController().signal);
        expect(running).toContain(`\tfixture_login\t${loginValue}`);
        await expect(session.exportCookies(["example.com"], new AbortController().signal)).rejects.toMatchObject({
          appError: { code: "browser_cookies_unavailable" },
        });

        // The fixture's encryption is the browser's: its ciphertext decrypts with the fixture key and host digest.
        const store = join(scratch, "chrome-written-Cookies");
        copyFileSync(join(profileDir, "Default", "Cookies"), store);
        const db = new Database(store, { readonly: true });
        const row = db.prepare("SELECT encrypted_value FROM cookies WHERE name = 'fixture_login'").get() as { encrypted_value: Buffer };
        db.close();
        expect(decryptBasicTextCookie("127.0.0.1", row.encrypted_value)).toBe(loginValue);

        // A normal exit (the last window closed) writes the cookie set just before it at once.
        command = "late-close";
        const closing = Date.now();
        await Promise.race([session.exited, sleep(EXIT_WAIT_MS).then(() => Promise.reject(new Error("the browser did not exit")))]);
        process.stderr.write(`host browser: exited ${Math.round((Date.now() - closing) / 100) / 10} s after the page was told to close\n`);
        expect(session.hasExited()).toBe(true);
        expect((await session.cookieSnapshot(["127.0.0.1"])).map((cookie) => cookie.name).sort()).toEqual(["fixture_late", "fixture_login"]);
        expect(await session.exportCookies(["127.0.0.1"], new AbortController().signal)).toContain(`\tfixture_late\t${lateValue}`);
        expect(existsSync(profileDir)).toBe(true);
      } finally {
        await session.close();
      }
      expect(existsSync(profileDir)).toBe(false);
      expect(processes().filter((info) => info.cmdline.includes(profileDir))).toEqual([]);
      expect(helpers.size).toBeGreaterThan(1);
      await until(() => (processes().some((info) => helpers.has(info.pid)) ? undefined : true), 10_000, "the crash handlers to exit");
      expect(userDirs.map((dir, index) => changed(before[index] as Map<string, string>, listing(dir)))).toEqual(userDirs.map(() => []));
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "reads a Chrome profile fixture with a .youtube.com cookie through yt-dlp, keeping only YouTube's cookies",
    async () => {
      const youtubeValue = randomBytes(12).toString("hex");
      const cookies: FixtureCookie[] = [
        { host: ".youtube.com", name: "fixture_yt", value: youtubeValue, expiresAt: Date.now() + HOUR_S * 1000, secure: true, httpOnly: true },
        { host: ".example.com", name: "fixture_other", value: "fixture-other" },
      ];
      // A store from scratch, and one the real browser wrote in the test above when it ran.
      const templates: Array<string | undefined> = [undefined];
      const written = join(scratch, "chrome-written-Cookies");
      if (existsSync(written)) templates.push(written);
      for (const [index, template] of templates.entries()) {
        const home = join(scratch, `youtube-home-${index}`);
        writeChromeHomeFixture(home, cookies, template === undefined ? {} : { template });
        const text = await ytDlp(home).dumpBrowserCookies({
          browser: "chrome",
          extractors: YOUTUBE_EXTRACTORS,
          signal: new AbortController().signal,
          timeoutMs: PLATFORM_METADATA_TIMEOUT_MS,
        });
        // yt-dlp writes neither the http-only mark nor a converted expiry (it keeps Chromium's microseconds since 1601).
        expect(text).toMatch(new RegExp(`^\\.youtube\\.com\\tTRUE\\t/\\tTRUE\\t\\d+\\tfixture_yt\\t${youtubeValue}$`, "m"));
        const kept = canonicalPlatformCookies(text, ["youtube.com"], Date.now());
        expect(kept).toContain(`\tfixture_yt\t${youtubeValue}`);
        expect(kept).not.toContain("fixture_other");
        expect(kept).not.toContain("fixture_login");
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "the start-up sweep ends a browser that Amber left running when it died, then removes the profile",
    async () => {
      const rootDir = join(scratch, "data", "tmp", "host-browser");
      const options = {
        rootDir,
        env: process.env,
        exportProfileCookies: () => Promise.reject(new Error("not used")),
        logger: silentLogger,
      };
      const attemptId = monotonicFactory()();
      const profileDir = join(rootDir, attemptId);
      // Amber "dies": the session is never closed and nothing of it is used again.
      await createHostBrowser(options).open(attemptId, `${origin}/idle`);
      const leader = processes().find((info) => info.pid === info.pgid && info.cmdline.includes(`--user-data-dir=${profileDir}`));
      expect(leader).toBeDefined();
      const members = processes().filter((info) => info.pgid === leader?.pid || info.cmdline.includes(profileDir));
      expect(members.length).toBeGreaterThan(1);
      expect(readFileSync(join(profileDir, ".amber-browser-pid"), "utf8").trim()).toBe(String(leader?.pid));

      await createHostBrowser(options).sweep();
      expect(existsSync(profileDir)).toBe(false);
      const ids = new Set(members.map((info) => info.pid));
      await until(() => (processes().some((info) => ids.has(info.pid) || info.cmdline.includes(profileDir)) ? undefined : true), 10_000, "the left-over browser to end");
    },
    TEST_TIMEOUT_MS,
  );
});
