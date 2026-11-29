import { spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monotonicFactory } from "ulid";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createHostBrowser, PROFILE_PID_FILE, runsProfile, type HostBrowserOptions } from "../../../../src/server/adapters/host-browser/index.ts";
import { isAmberError } from "../../../../src/server/domain/errors.ts";
import type { HostBrowserSession } from "../../../../src/server/ports/host-browser.ts";
import type { LogFields, Logger } from "../../../../src/server/ports/logger.ts";
import { HOST_BROWSER_LAUNCH_GRACE_MS, HOST_BROWSER_TERMINATE_GRACE_MS } from "../../../../src/shared/defaults.ts";
import { writeChromiumCookieStore } from "../../../fixtures/host-browser/chrome-profile.ts";

/**
 * A stand-in browser: a shell script that records its arguments and environment names into
 * `$HOME` (the only way out of its allowlisted environment) and then behaves as `$HOME/mode`
 * says: `exit` leaves at once; `solo` leaves on its own a second after the launch grace
 * period, alone in its group; `stay` keeps a helper `sleep` in its process group and waits;
 * `stubborn` does the same but ignores SIGTERM, helper included.
 */
const FAKE_BROWSER = `#!/bin/sh
printf '%s\\n' "$@" > "$HOME/args"
env | cut -d= -f1 | sort > "$HOME/env"
printf '%s\\n' "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME" > "$HOME/xdg"
mode="$(cat "$HOME/mode")"
case "$mode" in
  exit) exit 0 ;;
  solo) echo $$ > "$HOME/leader.pid"; exec sleep ${(HOST_BROWSER_LAUNCH_GRACE_MS + 1000) / 1000} ;;
  stubborn) trap '' TERM ;;
esac
sleep 600 &
echo $! > "$HOME/helper.pid"
echo $$ > "$HOME/leader.pid"
while :; do sleep 1; done
`;

const newId = monotonicFactory();
const dirs: string[] = [];
const sessions: HostBrowserSession[] = [];
// After all tests, not each: the launch tests run concurrently and share these lists.
afterAll(async () => {
  await Promise.all(sessions.splice(0).map((session) => session.close()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface LogLine {
  level: string;
  message: string;
  fields?: LogFields;
}

function recordingLogger(lines: LogLine[]): Logger {
  const log = (level: string) => (message: string, fields?: LogFields) => void lines.push({ level, message, ...(fields === undefined ? {} : { fields }) });
  const logger: Logger = { debug: log("debug"), info: log("info"), warn: log("warn"), error: log("error"), child: () => logger };
  return logger;
}

interface Fixture {
  home: string;
  rootDir: string;
  lines: LogLine[];
  options: HostBrowserOptions;
}

function fixture(mode: "exit" | "solo" | "stay" | "stubborn", overrides: Partial<HostBrowserOptions> = {}): Fixture {
  const home = mkdtempSync(join(tmpdir(), "amber-host-browser-"));
  dirs.push(home);
  writeFileSync(join(home, "mode"), mode);
  const executable = join(home, "fake-browser");
  writeFileSync(executable, FAKE_BROWSER);
  chmodSync(executable, 0o755);
  const lines: LogLine[] = [];
  const rootDir = join(home, "data", "tmp", "host-browser");
  const options: HostBrowserOptions = {
    rootDir,
    env: {
      HOME: home,
      PATH: "/usr/bin:/bin",
      DISPLAY: ":99",
      LANG: "",
      AMBER_SECRET_KEY: "test-only",
      AMBER_SIDECAR_TOKEN: "test-only",
      AMBER_HOST_BROWSER: "1",
      SOME_OTHER: "x",
      XDG_CONFIG_HOME: "/inherited/config",
      XDG_CACHE_HOME: "/inherited/cache",
    },
    exportProfileCookies: () => Promise.reject(new Error("not used")),
    logger: recordingLogger(lines),
    platform: "linux",
    findExecutable: () => executable,
    ...overrides,
  };
  return { home, rootDir, lines, options };
}

async function open(f: Fixture, attemptId = newId(), url = "https://passport.example.test/login?from=amber"): Promise<{ session: HostBrowserSession; profileDir: string }> {
  const session = await createHostBrowser(f.options).open(attemptId, url);
  sessions.push(session);
  return { session, profileDir: join(f.rootDir, attemptId) };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

function unavailableReason(error: unknown): unknown {
  expect(isAmberError(error)).toBe(true);
  if (!isAmberError(error)) return undefined;
  expect(error.appError.code).toBe("conflict.host_browser_unavailable");
  return error.appError.details?.["reason"];
}

/** Alive and not a zombie waiting to be reaped. */
function running(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
  } catch {
    return false;
  }
}

function pidFrom(path: string): number {
  return Number(readFileSync(path, "utf8").trim());
}

describe.skipIf(process.platform !== "linux")("host browser", () => {
  describe("availability", () => {
    it("is unsupported on other systems, needs a display and a browser", async () => {
      expect(createHostBrowser(fixture("stay", { platform: "win32" }).options).availability()).toEqual({ ok: false, reason: "unsupported_os" });
      expect(createHostBrowser(fixture("stay", { platform: "darwin" }).options).availability()).toEqual({ ok: false, reason: "unsupported_os" });
      expect(createHostBrowser(fixture("stay", { env: { HOME: "/nonexistent", PATH: "/usr/bin", DISPLAY: "" } }).options).availability()).toEqual({
        ok: false,
        reason: "no_display",
      });
      expect(createHostBrowser(fixture("stay", { findExecutable: () => undefined }).options).availability()).toEqual({ ok: false, reason: "no_browser" });
      expect(createHostBrowser(fixture("stay").options).availability()).toEqual({ ok: true });
      const wayland = fixture("stay", { env: { HOME: "/nonexistent", WAYLAND_DISPLAY: "wayland-0" } });
      expect(createHostBrowser(wayland.options).availability()).toEqual({ ok: true });
    });

    it("searches PATH by default", () => {
      const f = fixture("stay");
      const bin = join(f.home, "bin");
      mkdirSync(bin);
      const { findExecutable: _unused, ...rest } = f.options;
      expect(createHostBrowser({ ...rest, env: { ...rest.env, PATH: bin } }).availability()).toEqual({ ok: false, reason: "no_browser" });
      writeFileSync(join(bin, "chromium"), "#!/bin/sh\n");
      chmodSync(join(bin, "chromium"), 0o755);
      expect(createHostBrowser({ ...rest, env: { ...rest.env, PATH: bin } }).availability()).toEqual({ ok: true });
    });

    it("refuses to open with the reason, before touching the disk", async () => {
      const f = fixture("stay", { platform: "win32" });
      expect(unavailableReason(await rejection(createHostBrowser(f.options).open(newId(), "https://example.test/")))).toBe("unsupported_os");
      const g = fixture("stay", { findExecutable: () => undefined });
      expect(unavailableReason(await rejection(createHostBrowser(g.options).open(newId(), "https://example.test/")))).toBe("no_browser");
      expect(existsSync(f.rootDir)).toBe(false);
      expect(existsSync(g.rootDir)).toBe(false);
    });

    it("rejects an attempt id that is not a ULID and a page that is not a web address", async () => {
      const browser = createHostBrowser(fixture("stay").options);
      await expect(browser.open("../escape", "https://example.test/")).rejects.toThrow(TypeError);
      await expect(browser.open("01ARZ3NDEKTSV4RRFFQ69G5FA", "https://example.test/")).rejects.toThrow(TypeError);
      await expect(browser.open(newId(), "--remote-debugging-port=9222")).rejects.toThrow(TypeError);
      await expect(browser.open(newId(), "file:///etc/passwd")).rejects.toThrow(TypeError);
    });
  });

  describe.concurrent("launch", () => {
    it("starts the browser plainly with a fresh 0700 profile and the allowlisted environment only", async () => {
      const f = fixture("stay");
      mkdirSync(f.rootDir, { recursive: true, mode: 0o755 });
      chmodSync(f.rootDir, 0o755);
      const url = "https://passport.example.test/login?from=amber";
      const { session, profileDir } = await open(f, newId(), url);
      expect(session.hasExited()).toBe(false);
      expect(statSync(f.rootDir).mode & 0o777).toBe(0o700);
      expect(statSync(profileDir).mode & 0o777).toBe(0o700);
      expect(lstatSync(profileDir).isDirectory()).toBe(true);
      // The leader's pid, private, for the sweep after a crash of Amber.
      const pidFile = join(profileDir, PROFILE_PID_FILE);
      expect(statSync(pidFile).mode & 0o777).toBe(0o600);
      expect(Number(readFileSync(pidFile, "utf8"))).toBe(pidFrom(join(f.home, "leader.pid")));

      const args = readFileSync(join(f.home, "args"), "utf8").trimEnd().split("\n");
      expect(args).toEqual([`--user-data-dir=${profileDir}`, "--no-first-run", "--no-default-browser-check", "--password-store=basic", "--disable-sync", "--new-window", url]);
      for (const forbidden of ["--remote-debugging", "--enable-automation", "--headless", "--no-sandbox", "--disable-blink-features"]) {
        expect(args.some((arg) => arg.startsWith(forbidden))).toBe(false);
      }

      // `sh` adds PWD (and some shells SHLVL / _) of its own; nothing else arrives.
      const names = readFileSync(join(f.home, "env"), "utf8").trim().split("\n");
      expect(names.filter((name) => !["PWD", "SHLVL", "_", "OLDPWD"].includes(name))).toEqual(["DISPLAY", "HOME", "PATH", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]);
      expect(names.some((name) => name.startsWith("AMBER_"))).toBe(false);
      // The XDG directories are the profile's own, whatever the server inherited, so nothing
      // lands in the user's Chrome configuration; they are private and go with the profile.
      const xdg = [join(profileDir, "xdg-config"), join(profileDir, "xdg-cache")];
      expect(readFileSync(join(f.home, "xdg"), "utf8").trimEnd().split("\n")).toEqual(xdg);
      for (const dir of xdg) {
        expect(lstatSync(dir).isDirectory()).toBe(true);
        expect(statSync(dir).mode & 0o777).toBe(0o700);
      }

      const logged = JSON.stringify(f.lines);
      expect(logged).not.toContain("from=amber");
      expect(logged).not.toContain("test-only");
    });

    it("counts a browser that exits within the grace period as failed and removes its profile", async () => {
      const f = fixture("exit");
      const attemptId = newId();
      const started = Date.now();
      const error = await rejection(createHostBrowser(f.options).open(attemptId, "https://example.test/"));
      expect(unavailableReason(error)).toBe("launch_failed");
      expect(Date.now() - started).toBeLessThan(HOST_BROWSER_LAUNCH_GRACE_MS);
      expect(existsSync(join(f.rootDir, attemptId))).toBe(false);
      expect(f.lines.find((line) => line.message === "host_browser.launch_failed")?.fields).toMatchObject({ attemptId, exitCode: 0 });
      expect(JSON.stringify(f.lines)).not.toContain("example.test");
    });

    it("fails with launch_failed when the executable cannot be started", async () => {
      const f = fixture("stay", { findExecutable: () => "/nonexistent/google-chrome-stable" });
      const attemptId = newId();
      expect(unavailableReason(await rejection(createHostBrowser(f.options).open(attemptId, "https://example.test/")))).toBe("launch_failed");
      expect(existsSync(join(f.rootDir, attemptId))).toBe(false);
      expect(f.lines.find((line) => line.message === "host_browser.launch_failed")?.fields).toMatchObject({ code: "ENOENT" });
    });

    it("never reuses an existing profile directory", async () => {
      const f = fixture("stay");
      const attemptId = newId();
      mkdirSync(join(f.rootDir, attemptId), { recursive: true });
      writeFileSync(join(f.rootDir, attemptId, "sentinel"), "keep");
      expect(unavailableReason(await rejection(createHostBrowser(f.options).open(attemptId, "https://example.test/")))).toBe("launch_failed");
      expect(readFileSync(join(f.rootDir, attemptId, "sentinel"), "utf8")).toBe("keep");
      expect(existsSync(join(f.home, "args"))).toBe(false);
    });

    it("close() ends the whole process group and removes the profile, once", async () => {
      const f = fixture("stay");
      const { session, profileDir } = await open(f);
      const leader = pidFrom(join(f.home, "leader.pid"));
      const helper = pidFrom(join(f.home, "helper.pid"));
      expect(running(leader) && running(helper)).toBe(true);
      const first = session.close();
      expect(session.close()).toBe(first);
      await first;
      await session.exited;
      expect(session.hasExited()).toBe(true);
      expect(running(leader)).toBe(false);
      expect(running(helper)).toBe(false);
      expect(existsSync(profileDir)).toBe(false);
      await session.close();
    });

    it("close() kills a group that ignores SIGTERM after the grace period", async () => {
      const f = fixture("stubborn");
      const { session, profileDir } = await open(f);
      const helper = pidFrom(join(f.home, "helper.pid"));
      const started = Date.now();
      await session.close();
      expect(Date.now() - started).toBeGreaterThanOrEqual(HOST_BROWSER_TERMINATE_GRACE_MS - 100);
      expect(running(helper)).toBe(false);
      expect(session.hasExited()).toBe(true);
      expect(existsSync(profileDir)).toBe(false);
    });

    it("after the browser exits on its own, close() still ends helpers left in its group", async () => {
      const f = fixture("stay");
      const { session, profileDir } = await open(f);
      const leader = pidFrom(join(f.home, "leader.pid"));
      const helper = pidFrom(join(f.home, "helper.pid"));
      process.kill(leader, "SIGKILL");
      await session.exited;
      expect(session.hasExited()).toBe(true);
      expect(running(helper)).toBe(true);
      // The profile outlives the process until close(), so its cookies can still be read.
      expect(existsSync(profileDir)).toBe(true);
      await session.close();
      expect(running(helper)).toBe(false);
      expect(existsSync(profileDir)).toBe(false);
    });

    it("after the browser and its whole group are gone, close() never signals that group id again", async () => {
      const f = fixture("solo");
      const { session, profileDir } = await open(f);
      const leader = pidFrom(join(f.home, "leader.pid"));
      await session.exited;
      const kill = vi.spyOn(process, "kill");
      try {
        await session.close();
        expect(kill.mock.calls.filter(([pid]) => pid === -leader || pid === leader)).toEqual([]);
      } finally {
        kill.mockRestore();
      }
      expect(existsSync(profileDir)).toBe(false);
    });

    it("reads the profile's cookie store and exports only the domains' lines", async () => {
      const exported = [
        "# Netscape HTTP Cookie File",
        ".bilibili.com\tTRUE\t/\tFALSE\t1800000000\tSESSDATA\tfixture-sess",
        ".example.com\tTRUE\t/\tFALSE\t1800000000\tother\tfixture-other",
        "",
      ].join("\n");
      const seen: string[] = [];
      const f = fixture("stay", {
        exportProfileCookies: (profileDir) => {
          seen.push(profileDir);
          return Promise.resolve(exported);
        },
      });
      const { session, profileDir } = await open(f);
      expect(await session.cookieSnapshot([".bilibili.com"])).toEqual([]);
      writeChromiumCookieStore(join(profileDir, "Default", "Cookies"), [
        { host: ".bilibili.com", name: "SESSDATA", value: "fixture-sess", expiresAt: Date.now() + 60_000 },
        { host: ".example.com", name: "other", value: "fixture-other" },
      ]);
      const snapshot = await session.cookieSnapshot([".bilibili.com"]);
      expect(snapshot.map((cookie) => cookie.name)).toEqual(["SESSDATA"]);
      expect(snapshot[0]?.cipherDigest).toMatch(/^[0-9a-f]{64}$/);

      const signal = new AbortController().signal;
      expect(await session.exportCookies([".bilibili.com"], signal)).toBe("# Netscape HTTP Cookie File\n.bilibili.com\tTRUE\t/\tFALSE\t1800000000\tSESSDATA\tfixture-sess\n");
      expect(seen).toEqual([profileDir]);
      const error = await rejection(session.exportCookies([".xiaohongshu.com"], signal));
      expect(isAmberError(error) && error.appError.code).toBe("browser_cookies_unavailable");
      expect(JSON.stringify(f.lines)).not.toContain("fixture-");
    });
  });

  describe("sweep", () => {
    it("removes attempt-named directories only and never follows a link", async () => {
      const f = fixture("stay");
      const stale = newId();
      const target = join(f.home, "outside");
      mkdirSync(join(f.rootDir, stale, "Default"), { recursive: true });
      writeFileSync(join(f.rootDir, stale, "Default", "Cookies"), "x");
      // A link inside a stale profile is unlinked, not followed.
      mkdirSync(target);
      writeFileSync(join(target, "sentinel"), "keep");
      symlinkSync(target, join(f.rootDir, stale, "link"));
      // A link named like a profile, a file named like one, and an unrelated directory stay.
      const linkName = newId();
      symlinkSync(target, join(f.rootDir, linkName));
      const fileName = newId();
      writeFileSync(join(f.rootDir, fileName), "file");
      mkdirSync(join(f.rootDir, "not-an-attempt"));

      await createHostBrowser(f.options).sweep();
      expect(readdirSync(f.rootDir).sort()).toEqual([linkName, fileName, "not-an-attempt"].sort());
      expect(readFileSync(join(target, "sentinel"), "utf8")).toBe("keep");
      expect(lstatSync(join(f.rootDir, linkName)).isSymbolicLink()).toBe(true);
    });

    it("ends a browser left running by a previous run, then removes its profile", async () => {
      const f = fixture("stay");
      // Amber dies without closing: the session object is simply forgotten.
      const { profileDir } = await open(f);
      const leader = pidFrom(join(f.home, "leader.pid"));
      const helper = pidFrom(join(f.home, "helper.pid"));
      await createHostBrowser(f.options).sweep();
      expect(running(leader)).toBe(false);
      expect(running(helper)).toBe(false);
      expect(existsSync(profileDir)).toBe(false);
      expect(f.lines.find((line) => line.message === "host_browser.leftover_ended")?.fields).toMatchObject({ pid: leader });
    });

    it("never signals a recorded pid whose command line does not name the profile", async () => {
      const f = fixture("stay");
      const unrelated = spawn("sleep", ["600"], { detached: true, stdio: "ignore" });
      try {
        const pid = unrelated.pid as number;
        const stale = newId();
        const other = newId();
        mkdirSync(join(f.rootDir, stale), { recursive: true });
        writeFileSync(join(f.rootDir, stale, PROFILE_PID_FILE), `${pid}\n`);
        // pid 1 is never signalled, whatever its command line.
        mkdirSync(join(f.rootDir, other), { recursive: true });
        writeFileSync(join(f.rootDir, other, PROFILE_PID_FILE), "1\n");
        await createHostBrowser(f.options).sweep();
        expect(running(pid)).toBe(true);
        expect(readdirSync(f.rootDir)).toEqual([]);
        expect(f.lines.some((line) => line.message === "host_browser.leftover_ended")).toBe(false);
      } finally {
        unrelated.kill("SIGKILL");
      }
    });

    it("refuses a root that is a link", async () => {
      const f = fixture("stay");
      const target = join(f.home, "elsewhere");
      const stale = newId();
      mkdirSync(join(target, stale), { recursive: true });
      writeFileSync(join(target, stale, "sentinel"), "keep");
      mkdirSync(join(f.rootDir, ".."), { recursive: true });
      symlinkSync(target, f.rootDir);
      await createHostBrowser(f.options).sweep();
      expect(readFileSync(join(target, stale, "sentinel"), "utf8")).toBe("keep");
      expect(f.lines.find((line) => line.message === "host_browser.sweep_refused")).toMatchObject({ level: "warn" });
    });

    it("does nothing when the root does not exist", async () => {
      const f = fixture("stay");
      await expect(createHostBrowser(f.options).sweep()).resolves.toBeUndefined();
      expect(existsSync(f.rootDir)).toBe(false);
    });
  });
});

describe("runsProfile", () => {
  const profile = "/data/tmp/host-browser/01JABCDEFGHJKMNPQRSTVWXYZ0";
  it("matches the flag as a whole argument, in Chrome's rewritten one-string form too", () => {
    expect(runsProfile(`/opt/google/chrome/chrome --user-data-dir=${profile} --no-first-run`, profile)).toBe(true);
    expect(runsProfile(`chrome --type=renderer --user-data-dir=${profile}`, profile)).toBe(true);
  });

  it("does not match another profile, a longer path or no flag", () => {
    expect(runsProfile(`chrome --user-data-dir=${profile}X`, profile)).toBe(false);
    expect(runsProfile(`chrome --user-data-dir=${profile}/sub`, profile)).toBe(false);
    expect(runsProfile(`chrome --user-data-dir=/other${profile}`, profile)).toBe(false);
    expect(runsProfile(`sleep 600`, profile)).toBe(false);
  });
});
