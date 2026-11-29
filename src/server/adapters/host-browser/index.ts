import { spawn, type ChildProcess } from "node:child_process";
import { chmod, lstat, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { HOST_BROWSER_LAUNCH_GRACE_MS, HOST_BROWSER_TERMINATE_GRACE_MS } from "../../../shared/defaults.ts";
import { isUlid } from "../../../shared/ids.ts";
import { amberError } from "../../domain/errors.ts";
import type { HostBrowser, HostBrowserAvailability, HostBrowserSession, HostCookieMeta } from "../../ports/host-browser.ts";
import type { Logger } from "../../ports/logger.ts";
import { assertChildEnvSafe } from "../../ports/process-runner.ts";
import { filterNetscapeCookies, readCookieMeta } from "./cookie-store.ts";
import { findBrowserExecutable } from "./executable.ts";

export interface HostBrowserOptions {
  /** `<dataDir>/tmp/host-browser`; created 0700 if missing. */
  rootDir: string;
  /** The server's process environment; only the allowlisted variables reach the browser. */
  env: Readonly<Record<string, string | undefined>>;
  /** Netscape cookies.txt of a Chromium profile directory (wired to yt-dlp `chrome+basictext:<dir>` by compose). Fails with browser_cookies_unavailable. */
  exportProfileCookies(profileDir: string, signal: AbortSignal): Promise<string>;
  logger: Logger;
  /** Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  /** Defaults to searching `env.PATH` for Chrome, Chromium or Edge. */
  findExecutable?: () => string | undefined;
}

/**
 * The browser's whole environment: what it needs to find its libraries, reach the display
 * and the desktop session bus, and pick its UI language. Nothing of Amber's own (master key,
 * tokens, deployment switches) reaches a process that renders a third-party site.
 */
export const HOST_BROWSER_ENV_ALLOWLIST = [
  "HOME",
  "PATH",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XDG_RUNTIME_DIR",
  "XAUTHORITY",
  "DBUS_SESSION_BUS_ADDRESS",
  "LANG",
] as const;

/** Polling of the process group while it shuts down. */
const GROUP_POLL_MS = 100;
/** A SIGKILLed group is gone within moments; this only bounds the wait for the kernel. */
const GROUP_KILL_WAIT_MS = 1000;
/** Removing a profile whose last writer has just died can race the final file writes. */
const PROFILE_REMOVE_RETRIES = 5;
const PROFILE_REMOVE_RETRY_DELAY_MS = 200;

/**
 * The browser's main process id, written into the profile right after the start, so that a
 * start-up sweep after Amber itself died can end a browser it left running.
 */
export const PROFILE_PID_FILE = ".amber-browser-pid";
/** A pid file is a few digits; anything larger is not one. */
const PID_FILE_MAX_BYTES = 32;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function hostBrowserUnavailable(reason: Exclude<HostBrowserAvailability, { ok: true }>["reason"] | "launch_failed"): Error {
  return amberError("conflict", `host browser unavailable: ${reason}`, {
    code: "conflict.host_browser_unavailable",
    details: { reason },
  });
}

/**
 * The command line of the login window. Deliberately plain: no remote debugging port or
 * pipe (a page in a browser driven that way sees `navigator.webdriver === true`, and a
 * platform may treat the window as a bot), no automation or headless switch, the sandbox on,
 * nothing that hides automation either. The other switches only keep a fresh profile quiet:
 * no first-run or default-browser prompt, no sync sign-in, and the fixed basic password
 * store, so the profile's cookies are not tied to the desktop keyring and the export can
 * decrypt them with yt-dlp's `+basictext` key.
 */
export function hostBrowserArgs(profileDir: string, url: string): string[] {
  return [
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--password-store=basic",
    "--disable-sync",
    "--new-window",
    url,
  ];
}

/**
 * Per-profile XDG base directories. `--user-data-dir` moves the profile but not what
 * Chrome derives from its default user data directory `$XDG_CONFIG_HOME/google-chrome`
 * (crash reports, the crash handler's database and settings) or keeps under
 * `$XDG_CACHE_HOME`; left alone, a login window would write into the user's own Chrome
 * configuration. Pointing both into the profile keeps every such file private to the
 * attempt and removed with it. They are set, never inherited: whatever the server's own
 * environment says, the browser gets these.
 */
export const PROFILE_XDG_DIRS = { XDG_CONFIG_HOME: "xdg-config", XDG_CACHE_HOME: "xdg-cache" } as const;

/**
 * The allowlisted, non-empty variables of `env` (never an `AMBER_*` one) plus the
 * profile's own XDG directories. `HOME` stays the user's: X authority, the session bus and
 * NSS look there. NSS's certificate store `$HOME/.pki/nssdb` is therefore the user's own;
 * a login that imports no certificate neither creates nor changes it.
 */
export function hostBrowserEnv(env: Readonly<Record<string, string | undefined>>, profileDir: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of HOST_BROWSER_ENV_ALLOWLIST) {
    const value = env[name];
    if (value !== undefined && value !== "" && !name.startsWith("AMBER_")) {
      result[name] = value;
    }
  }
  for (const [name, dir] of Object.entries(PROFILE_XDG_DIRS)) {
    result[name] = join(profileDir, dir);
  }
  assertChildEnvSafe(result);
  return result;
}

/** Sends `signal` to the process group; false once no process of it is left. */
function signalGroup(pgid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pgid, signal);
    return true;
  } catch (error) {
    // EPERM: a member exists but cannot be signalled (it changed credentials); still alive.
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function waitGroupGone(pgid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (signalGroup(pgid, 0)) {
    if (Date.now() >= deadline) {
      return false;
    }
    await sleep(GROUP_POLL_MS);
  }
  return true;
}

/**
 * Ends the group: SIGTERM, then SIGKILL for whatever is left after the grace period. The
 * caller sends it even when the leader already exited if the group was not empty then,
 * because helpers of a crashed browser can outlive it. A group id names a live group only
 * while one of its members lives; the kernel does not hand out the number again before that.
 */
async function endGroup(pgid: number): Promise<void> {
  if (!signalGroup(pgid, "SIGTERM")) {
    return;
  }
  if (await waitGroupGone(pgid, HOST_BROWSER_TERMINATE_GRACE_MS)) {
    return;
  }
  signalGroup(pgid, "SIGKILL");
  await waitGroupGone(pgid, GROUP_KILL_WAIT_MS);
}

/**
 * The arguments of process `pid` joined with spaces, or `undefined` when it is gone. Chrome
 * rewrites its main process's arguments into one space-separated string, so a match is
 * made on the joined form, at a word boundary.
 */
async function commandLine(pid: number): Promise<string | undefined> {
  try {
    return (await readFile(`/proc/${pid}/cmdline`, "utf8")).split("\0").filter(Boolean).join(" ");
  } catch {
    return undefined;
  }
}

async function processGroupOf(pid: number): Promise<number | undefined> {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    // `pid (comm) state ppid pgrp ...`; comm may hold spaces and parentheses.
    const pgrp = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]);
    return Number.isInteger(pgrp) ? pgrp : undefined;
  } catch {
    return undefined;
  }
}

/** Whether `cmdline` is a browser started with exactly `profileDir` as its user data directory. */
export function runsProfile(cmdline: string, profileDir: string): boolean {
  const flag = `--user-data-dir=${profileDir}`;
  let index = cmdline.indexOf(flag);
  while (index !== -1) {
    const before = index === 0 ? " " : cmdline[index - 1];
    const after = cmdline[index + flag.length] ?? " ";
    if (before === " " && after === " ") {
      return true;
    }
    index = cmdline.indexOf(flag, index + 1);
  }
  return false;
}

/**
 * Ends a browser a previous run of Amber left running with `profileDir`, as recorded by the
 * pid file. The recorded pid is signalled only while its command line still names this very
 * profile: after a reboot or a long while the number may belong to an unrelated process.
 */
async function endLeftoverBrowser(profileDir: string, attemptId: string, logger: Logger): Promise<void> {
  const pidFile = join(profileDir, PROFILE_PID_FILE);
  const info = await lstat(pidFile).catch(() => undefined);
  if (info === undefined || !info.isFile() || info.size > PID_FILE_MAX_BYTES) {
    return;
  }
  const text = (await readFile(pidFile, "utf8")).trim();
  const pid = /^\d+$/.test(text) ? Number(text) : 0;
  if (pid <= 1) {
    return;
  }
  const cmdline = await commandLine(pid);
  if (cmdline === undefined || !runsProfile(cmdline, profileDir)) {
    return;
  }
  logger.info("host_browser.leftover_ended", { attemptId, pid });
  if ((await processGroupOf(pid)) === pid) {
    await endGroup(pid);
    return;
  }
  // Not a group leader (not how Amber starts it): end that process alone.
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  const deadline = Date.now() + HOST_BROWSER_TERMINATE_GRACE_MS;
  while (Date.now() < deadline && (await commandLine(pid)) !== undefined) {
    await sleep(GROUP_POLL_MS);
  }
  const still = await commandLine(pid);
  if (still !== undefined && runsProfile(still, profileDir)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Gone meanwhile.
    }
  }
}

async function removeProfile(profileDir: string, attemptId: string, logger: Logger): Promise<void> {
  try {
    await rm(profileDir, { recursive: true, force: true, maxRetries: PROFILE_REMOVE_RETRIES, retryDelay: PROFILE_REMOVE_RETRY_DELAY_MS });
  } catch (error) {
    logger.warn("host_browser.profile_left_behind", { attemptId, code: (error as NodeJS.ErrnoException).code ?? "unknown" });
  }
}

/** Creates the root (0700, a real directory) and the attempt's fresh profile directory (0700, never an existing one) with its XDG directories. */
async function createProfile(rootDir: string, profileDir: string): Promise<void> {
  await mkdir(rootDir, { recursive: true, mode: 0o700 });
  const root = await lstat(rootDir);
  if (!root.isDirectory() || root.isSymbolicLink()) {
    throw new Error("host-browser root is not a directory");
  }
  await chmod(rootDir, 0o700);
  // Without `recursive`, mkdir fails with EEXIST for anything already there, link or not.
  await mkdir(profileDir, { mode: 0o700 });
  const profile = await lstat(profileDir);
  if (!profile.isDirectory() || profile.isSymbolicLink()) {
    throw new Error("host-browser profile is not a directory");
  }
  await chmod(profileDir, 0o700);
  for (const dir of Object.values(PROFILE_XDG_DIRS)) {
    await mkdir(join(profileDir, dir), { mode: 0o700 });
  }
}

class Session implements HostBrowserSession {
  /**
   * Settles when the main process exits. The browser ends its helpers before it exits
   * normally, and a crashed one leaves helpers that `close()` still ends with the group.
   */
  readonly exited: Promise<void>;
  private readonly child: ChildProcess;
  private readonly attemptId: string;
  private readonly profileDir: string;
  private readonly options: HostBrowserOptions;
  private ended = false;
  /** Set when the leader exited with no process of its group left: the group id is then free for reuse and never signalled again. */
  private groupGone = false;
  private closing: Promise<void> | undefined;

  constructor(child: ChildProcess, attemptId: string, profileDir: string, options: HostBrowserOptions) {
    this.child = child;
    this.attemptId = attemptId;
    this.profileDir = profileDir;
    this.options = options;
    this.exited = new Promise((resolve) => {
      const done = () => {
        this.ended = true;
        resolve();
      };
      child.once("exit", () => {
        if (child.pid !== undefined && !signalGroup(child.pid, 0)) {
          this.groupGone = true;
        }
        done();
      });
      // `error` without `exit`: the executable could not be started at all.
      child.on("error", done);
    });
  }

  hasExited(): boolean {
    return this.ended;
  }

  cookieSnapshot(domains: readonly string[]): Promise<HostCookieMeta[]> {
    return readCookieMeta(this.profileDir, domains, this.options.logger);
  }

  async exportCookies(domains: readonly string[], signal: AbortSignal): Promise<string> {
    const text = await this.options.exportProfileCookies(this.profileDir, signal);
    const kept = filterNetscapeCookies(text, domains);
    if (kept === undefined) {
      throw amberError("browser_cookies_unavailable", "the login profile holds no cookie of the platform's domains");
    }
    return kept;
  }

  close(): Promise<void> {
    this.closing ??= this.closeOnce();
    return this.closing;
  }

  private async closeOnce(): Promise<void> {
    // Residual window: when the leader exits while helpers still run and those helpers then
    // all exit before this point, the group id is free again; a process started meanwhile
    // that makes itself a group leader with that very number would receive the signals. The
    // kernel reuses numbers only after cycling through the whole pid range, so this needs a
    // pid wrap within that interval.
    try {
      if (this.child.pid !== undefined && !this.groupGone) {
        await endGroup(this.child.pid);
      }
    } catch (error) {
      this.options.logger.warn("host_browser.terminate_failed", { attemptId: this.attemptId, code: (error as NodeJS.ErrnoException).code ?? "unknown" });
    }
    await removeProfile(this.profileDir, this.attemptId, this.options.logger);
    this.options.logger.info("host_browser.closed", { attemptId: this.attemptId, exitCode: this.child.exitCode, signal: this.child.signalCode });
  }
}

/**
 * The host's Chrome, Chromium or Edge as a login window (Linux only). Each attempt gets a
 * fresh profile `<rootDir>/<attemptId>`; the browser runs detached as the leader of its own
 * process group, so ending the attempt can end the browser with every helper it started.
 */
export function createHostBrowser(options: HostBrowserOptions): HostBrowser {
  const platform = options.platform ?? process.platform;
  const findExecutable = options.findExecutable ?? (() => findBrowserExecutable(options.env["PATH"]));
  const logger = options.logger;

  function resolve(): { ok: true; executable: string } | Exclude<HostBrowserAvailability, { ok: true }> {
    if (platform !== "linux") {
      return { ok: false, reason: "unsupported_os" };
    }
    const display = options.env["DISPLAY"] ?? "";
    const wayland = options.env["WAYLAND_DISPLAY"] ?? "";
    if (display === "" && wayland === "") {
      return { ok: false, reason: "no_display" };
    }
    const executable = findExecutable();
    return executable === undefined ? { ok: false, reason: "no_browser" } : { ok: true, executable };
  }

  return {
    availability(): HostBrowserAvailability {
      const resolved = resolve();
      return resolved.ok ? { ok: true } : resolved;
    },

    async open(attemptId: string, url: string): Promise<HostBrowserSession> {
      if (!isUlid(attemptId)) {
        throw new TypeError("a host-browser attempt id must be a ULID");
      }
      // The URL is the last argument; anything but a web address could be read as a switch.
      const protocol = URL.canParse(url) ? new URL(url).protocol : "";
      if (protocol !== "https:" && protocol !== "http:") {
        throw new TypeError("a host-browser login page must be an http(s) URL");
      }
      const resolved = resolve();
      if (!resolved.ok) {
        throw hostBrowserUnavailable(resolved.reason);
      }
      const profileDir = join(options.rootDir, attemptId);
      try {
        await createProfile(options.rootDir, profileDir);
      } catch (error) {
        logger.warn("host_browser.profile_failed", { attemptId, code: (error as NodeJS.ErrnoException).code ?? "unknown" });
        throw hostBrowserUnavailable("launch_failed");
      }

      // A fresh `--user-data-dir` never matches the profile lock of a browser already
      // running, so the launcher does not hand the URL to that browser and exit: it starts a
      // browser of its own. The Chrome and Edge launchers are shell scripts that `exec` the
      // browser binary, so the spawned process stays the browser's main process for its
      // whole life. `detached` makes it a session and process-group leader, the handle by
      // which every helper process is ended. Chrome's crash handlers detach into sessions of
      // their own; they leave on their own once the browser is gone, killed or not.
      let child: ChildProcess;
      try {
        child = spawn(resolved.executable, hostBrowserArgs(profileDir, url), {
          detached: true,
          stdio: "ignore",
          env: hostBrowserEnv(options.env, profileDir),
        });
      } catch (error) {
        await removeProfile(profileDir, attemptId, logger);
        logger.warn("host_browser.launch_failed", { attemptId, executable: resolved.executable, code: (error as NodeJS.ErrnoException).code ?? "unknown" });
        throw hostBrowserUnavailable("launch_failed");
      }
      const session = new Session(child, attemptId, profileDir, options);
      // The server's lifetime is not tied to the window's; shutdown ends it through `close()`.
      child.unref();
      if (child.pid !== undefined) {
        try {
          await writeFile(join(profileDir, PROFILE_PID_FILE), `${child.pid}\n`, { mode: 0o600, flag: "wx" });
        } catch (error) {
          // Only the sweep after a crash of Amber needs it; the attempt itself works without.
          logger.warn("host_browser.pid_file_failed", { attemptId, code: (error as NodeJS.ErrnoException).code ?? "unknown" });
        }
      }

      let launchError: NodeJS.ErrnoException | undefined;
      child.once("error", (error) => {
        launchError = error;
      });
      const stayedUp = await Promise.race([session.exited.then(() => false), sleep(HOST_BROWSER_LAUNCH_GRACE_MS).then(() => true)]);
      if (!stayedUp || session.hasExited()) {
        logger.warn("host_browser.launch_failed", {
          attemptId,
          executable: resolved.executable,
          exitCode: child.exitCode,
          signal: child.signalCode,
          ...(launchError === undefined ? {} : { code: launchError.code ?? "unknown" }),
        });
        await session.close();
        throw hostBrowserUnavailable("launch_failed");
      }
      logger.info("host_browser.launched", { attemptId, executable: resolved.executable, pid: child.pid });
      return session;
    },

    async sweep(): Promise<void> {
      let names: string[];
      try {
        const root = await lstat(options.rootDir);
        // A linked root could lead the removal anywhere; a valid one is created as a real directory.
        if (!root.isDirectory() || root.isSymbolicLink()) {
          logger.warn("host_browser.sweep_refused", { reason: "root_not_directory" });
          return;
        }
        names = await readdir(options.rootDir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          logger.warn("host_browser.sweep_failed", { code: (error as NodeJS.ErrnoException).code ?? "unknown" });
        }
        return;
      }
      for (const name of names) {
        if (!isUlid(name)) {
          continue;
        }
        const path = join(options.rootDir, name);
        try {
          const entry = await lstat(path);
          // A link named like a profile is left alone: removing it recursively could reach
          // whatever it points to. `rm` itself unlinks links inside a profile without following them.
          if (!entry.isDirectory() || entry.isSymbolicLink()) {
            continue;
          }
          await endLeftoverBrowser(path, name, logger);
          await rm(path, { recursive: true, force: true, maxRetries: PROFILE_REMOVE_RETRIES, retryDelay: PROFILE_REMOVE_RETRY_DELAY_MS });
          logger.info("host_browser.profile_swept", { attemptId: name });
        } catch (error) {
          logger.warn("host_browser.sweep_failed", { attemptId: name, code: (error as NodeJS.ErrnoException).code ?? "unknown" });
        }
      }
    },
  };
}
