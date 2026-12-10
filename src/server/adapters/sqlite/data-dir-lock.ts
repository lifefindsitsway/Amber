import { existsSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import type { SqliteConnection } from "./database.ts";

/** The lock file in the root of a server-mode data directory. */
export const DATA_DIR_LOCK_FILE = "amber.lock";

/** Another process holds the data directory: a running server, or a `reset-password` in progress. */
export class DataDirBusyError extends Error {
  constructor(dataDir: string) {
    super(`another Amber process is using the data directory ${dataDir}; stop it first`);
    this.name = "DataDirBusyError";
  }
}

const isBusy = (error: unknown): boolean => {
  const code = (error as { code?: unknown }).code;
  return code === "SQLITE_BUSY" || code === "SQLITE_LOCKED";
};

/**
 * Process-level exclusion on a data directory: an exclusive SQLite transaction on a lock file,
 * held for the lifetime of the connection. The operating system drops the lock when the
 * process exits or crashes, so a stale lock cannot outlive its holder. SQLite also refuses a
 * second connection inside the same process, which is what tests rely on.
 *
 * The lock is a separate file, not `amber.db` itself: the database runs in WAL mode, where an
 * exclusive transaction would not keep a second process from reading or wait out its writes.
 */
export class DataDirLock {
  private db: SqliteConnection | undefined;

  private constructor(db: SqliteConnection) {
    this.db = db;
  }

  /** Takes the lock without waiting; throws `DataDirBusyError` while another holder has it. */
  static acquire(dataDir: string): DataDirLock {
    const db: SqliteConnection = new Database(join(dataDir, DATA_DIR_LOCK_FILE), { timeout: 0 });
    try {
      // No journal file beside the lock: nothing is ever written in this transaction.
      db.pragma("journal_mode = MEMORY");
      db.exec("BEGIN EXCLUSIVE");
    } catch (error) {
      db.close();
      throw isBusy(error) ? new DataDirBusyError(dataDir) : error;
    }
    return new DataDirLock(db);
  }

  /** Releases the lock; safe to call more than once. */
  release(): void {
    const db = this.db;
    this.db = undefined;
    db?.close();
  }
}

/**
 * Whether a process holds the data directory right now, probed once without waiting. A
 * directory without a lock file was never used by server mode (the desktop client does not
 * lock) and reads as free.
 */
export function isDataDirLocked(dataDir: string): boolean {
  const file = join(dataDir, DATA_DIR_LOCK_FILE);
  if (!existsSync(file)) {
    return false;
  }
  let lock: DataDirLock;
  try {
    lock = DataDirLock.acquire(dataDir);
  } catch (error) {
    if (error instanceof DataDirBusyError) {
      return true;
    }
    throw error;
  }
  lock.release();
  return false;
}
