import { accessSync, closeSync, constants, openSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, delimiter, isAbsolute, join } from "node:path";

/** Chrome, Chromium and Edge launcher names, in the order they are preferred. */
export const BROWSER_EXECUTABLE_NAMES = [
  "google-chrome-stable",
  "google-chrome",
  "chromium",
  "chromium-browser",
  "microsoft-edge-stable",
  "microsoft-edge",
] as const;

const SNAP_ROOT = "/snap/";
/** Enough of a launcher script to see the snap command it hands over to. */
const SCRIPT_PEEK_BYTES = 4096;

/**
 * Whether `path` starts a snap package. A snap browser runs confined to its own home
 * directories and cannot use a profile under Amber's data directory, so it would open a
 * window Amber can never read. Snap commands are links into `/snap/` or onto `/usr/bin/snap`;
 * Ubuntu's `chromium-browser` deb is a small script that runs the snap.
 */
function isSnap(path: string, real: string): boolean {
  if (path.startsWith(SNAP_ROOT) || real.startsWith(SNAP_ROOT) || basename(real) === "snap") {
    return true;
  }
  let fd: number | undefined;
  try {
    fd = openSync(real, "r");
    const head = Buffer.alloc(SCRIPT_PEEK_BYTES);
    const length = readSync(fd, head, 0, head.length, 0);
    const text = head.subarray(0, length).toString("latin1");
    return text.startsWith("#!") && /\/snap\/|\bsnap run\b/.test(text);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
}

function usable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) {
      return false;
    }
    accessSync(path, constants.X_OK);
    return !isSnap(path, realpathSync(path));
  } catch {
    return false;
  }
}

/**
 * The first Chrome / Chromium / Edge launcher on `pathVariable` that is an executable
 * regular file (links resolved) and not a snap. Relative PATH entries are ignored: they would
 * resolve against the server's working directory.
 */
export function findBrowserExecutable(pathVariable: string | undefined): string | undefined {
  const dirs = (pathVariable ?? "").split(delimiter).filter((dir) => dir !== "" && isAbsolute(dir));
  for (const name of BROWSER_EXECUTABLE_NAMES) {
    for (const dir of dirs) {
      const candidate = join(dir, name);
      if (usable(candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
}
