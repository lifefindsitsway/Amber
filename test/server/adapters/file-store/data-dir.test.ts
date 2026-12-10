import { chmodSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureDataDir } from "../../../../src/server/adapters/file-store/data-dir.ts";
import { tempDataDir } from "../../../tools/sqlite.ts";

describe("ensureDataDir", () => {
  it("creates backups/ and secrets/ as private directories, and tightens them again on the next start", () => {
    const root = join(tempDataDir("amber-data-"), "nested", "data");
    const layout = ensureDataDir(root);
    expect(layout).toEqual({
      root,
      database: join(root, "amber.db"),
      backups: join(root, "backups"),
      secrets: join(root, "secrets"),
    });
    if (process.platform === "win32") return;
    expect(statSync(layout.backups).mode & 0o777).toBe(0o700);
    expect(statSync(layout.secrets).mode & 0o777).toBe(0o700);
    chmodSync(layout.secrets, 0o755);
    ensureDataDir(root);
    expect(statSync(layout.secrets).mode & 0o777).toBe(0o700);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("creates the root as 0700 and tightens an existing root this user owns, without touching what is inside", () => {
    if (process.platform === "win32") return;
    const fresh = join(tempDataDir("amber-data-"), "fresh");
    ensureDataDir(fresh);
    expect(statSync(fresh).mode & 0o777).toBe(0o700);

    const existing = tempDataDir("amber-data-");
    chmodSync(existing, 0o755);
    const media = join(existing, "media");
    mkdirSync(media, { mode: 0o755 });
    chmodSync(media, 0o755);
    ensureDataDir(existing);
    expect(statSync(existing).mode & 0o777).toBe(0o700);
    expect(statSync(media).mode & 0o777).toBe(0o755);
  });

  it("leaves the mode of a root owned by another user as it is", () => {
    if (process.platform === "win32") return;
    const root = tempDataDir("amber-data-");
    chmodSync(root, 0o750);
    const owner = statSync(root).uid;
    vi.spyOn(process, "getuid").mockReturnValue(owner + 1);
    ensureDataDir(root);
    expect(statSync(root).mode & 0o777).toBe(0o750);
  });
});
