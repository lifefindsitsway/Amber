import { chmodSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";

export interface DataDirLayout {
  root: string;
  database: string;
  /** Pre-migration snapshots and backup archives. */
  backups: string;
  /** `master.key` in server mode. */
  secrets: string;
}

export function dataDirLayout(root: string): DataDirLayout {
  return { root, database: join(root, "amber.db"), backups: join(root, "backups"), secrets: join(root, "secrets") };
}

/**
 * Creates the data directory skeleton. The root, `backups/` and `secrets/` are private to
 * the service account (0700, re-applied on every start in case they were loosened); Windows
 * ignores POSIX modes and relies on the per-user app data ACLs instead.
 *
 * The root is tightened only when this process's user owns it, and never recursively: an
 * operator may have handed the service a directory owned by someone else on purpose, and
 * what lies inside belongs to Amber's own layout.
 */
export function ensureDataDir(root: string): DataDirLayout {
  const layout = dataDirLayout(root);
  mkdirSync(layout.root, { recursive: true, mode: 0o700 });
  const uid = process.getuid?.();
  if (uid !== undefined && statSync(layout.root).uid === uid) {
    chmodSync(layout.root, 0o700);
  }
  for (const privateDir of [layout.backups, layout.secrets]) {
    mkdirSync(privateDir, { recursive: true, mode: 0o700 });
    chmodSync(privateDir, 0o700);
  }
  return layout;
}
