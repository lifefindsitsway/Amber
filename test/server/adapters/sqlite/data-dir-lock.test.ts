import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { DATA_DIR_LOCK_FILE, DataDirBusyError, DataDirLock, isDataDirLocked } from "../../../../src/server/adapters/sqlite/data-dir-lock.ts";
import { tempDataDir } from "../../../tools/sqlite.ts";

const LOCK_MODULE = pathToFileURL(join(import.meta.dirname, "../../../../src/server/adapters/sqlite/data-dir-lock.ts")).href;

const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
});

/** Another process that takes the lock and keeps it until killed; resolves once it holds it. */
function holdInChild(dataDir: string): Promise<ChildProcess> {
  const script = `const { DataDirLock } = await import(${JSON.stringify(LOCK_MODULE)});
globalThis.lock = DataDirLock.acquire(${JSON.stringify(dataDir)});
process.stdout.write("held\\n");
setInterval(() => globalThis.lock, 60_000);`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  return new Promise((resolve, reject) => {
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.stdout?.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("held")) resolve(child);
    });
    child.once("exit", (code) => reject(new Error(`holder exited ${code}: ${stderr}`)));
  });
}

const exited = (child: ChildProcess): Promise<void> => new Promise((resolve) => child.once("exit", () => resolve()));

describe("DataDirLock", () => {
  it("refuses a second holder in the same process until the first releases", () => {
    const dir = tempDataDir();
    const first = DataDirLock.acquire(dir);
    expect(() => DataDirLock.acquire(dir)).toThrow(DataDirBusyError);
    expect(isDataDirLocked(dir)).toBe(true);
    first.release();
    first.release();
    expect(isDataDirLocked(dir)).toBe(false);
    DataDirLock.acquire(dir).release();
    // Only the lock file itself is left behind: no journal beside it.
    expect(readdirSync(dir)).toEqual([DATA_DIR_LOCK_FILE]);
  });

  it("refuses a second process, and is free again once the holder is killed with SIGKILL", async () => {
    const dir = tempDataDir();
    const holder = await holdInChild(dir);
    expect(() => DataDirLock.acquire(dir)).toThrow(DataDirBusyError);
    expect(isDataDirLocked(dir)).toBe(true);
    holder.kill("SIGKILL");
    await exited(holder);
    expect(isDataDirLocked(dir)).toBe(false);
    DataDirLock.acquire(dir).release();
  });

  it("reads a directory without a lock file as free and does not create one when probing", () => {
    const dir = tempDataDir();
    expect(isDataDirLocked(dir)).toBe(false);
    expect(existsSync(join(dir, DATA_DIR_LOCK_FILE))).toBe(false);
  });
});
