import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Argon2PasswordHasher } from "../../src/server/adapters/auth/server/password.ts";
import { dataDirLayout } from "../../src/server/adapters/file-store/data-dir.ts";
import { DataDirBusyError, DataDirLock } from "../../src/server/adapters/sqlite/data-dir-lock.ts";
import { openDatabase, readSchemaVersion, type SqliteConnection } from "../../src/server/adapters/sqlite/database.ts";
import { latestSchemaVersion, MIGRATIONS } from "../../src/server/adapters/sqlite/migrations.ts";
import { SqliteRepository } from "../../src/server/adapters/sqlite/repository.ts";
import { ResetAborted, runResetPasswordCommand, type ResetPasswordDeps, type ResetTerminal } from "../../src/server/reset-password.ts";
import { PASSWORD_MIN_LEN } from "../../src/shared/defaults.ts";
import { FAST_ARGON2 } from "../fixtures/server/server-app.ts";
import { tempDataDir } from "../tools/sqlite.ts";

const MAIN = join(import.meta.dirname, "../../src/server/main.ts");
const NEW_PASSWORD = "n".repeat(PASSWORD_MIN_LEN);
const OLD_PASSWORD = "o".repeat(PASSWORD_MIN_LEN);
const hasher = new Argon2PasswordHasher(FAST_ARGON2);

type Answer = string | typeof CTRL_C;
const CTRL_C = Symbol("Ctrl+C");

/** A terminal answering from a script; every prompt and line written is kept. */
function scripted(answers: Answer[], interactive = true): ResetTerminal & { transcript: string[]; hidden: string[] } {
  const queue = [...answers];
  const next = (prompt: string, hidden: boolean): Promise<string> => {
    terminal.transcript.push(prompt);
    if (hidden) terminal.hidden.push(prompt);
    const answer = queue.shift();
    if (answer === undefined) return Promise.reject(new Error(`no scripted answer for ${JSON.stringify(prompt)}`));
    return answer === CTRL_C ? Promise.reject(new ResetAborted()) : Promise.resolve(answer);
  };
  const terminal = {
    interactive,
    transcript: [] as string[],
    hidden: [] as string[],
    write: (text: string) => void terminal.transcript.push(text),
    ask: (prompt: string) => next(prompt, false),
    askHidden: (prompt: string) => next(prompt, true),
  };
  return terminal;
}

const opened: SqliteConnection[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) db.close();
});

function database(dir: string): SqliteConnection {
  const { db } = openDatabase(join(dir, "amber.db"), { backupDir: join(dir, "backups") });
  opened.push(db);
  return db;
}

/** A data directory with one account and two live sessions; `login: false` leaves it without a credential. */
async function instance(account: { role?: string; status?: string; login?: boolean } = {}, extraAccounts = 0): Promise<{ dir: string; db: SqliteConnection }> {
  const dir = tempDataDir("amber-reset-");
  const db = database(dir);
  db.prepare("INSERT INTO user (id, role, status, created_at) VALUES ('acct-1', ?, ?, 1)").run(account.role ?? "admin", account.status ?? "active");
  if (account.login !== false) {
    db.prepare("INSERT INTO user_credential (user_id, username, password_hash, must_change_password) VALUES ('acct-1', 'owner', ?, 1)").run(await hasher.hash(OLD_PASSWORD));
  }
  for (let i = 0; i < extraAccounts; i += 1) {
    db.prepare("INSERT INTO user (id, role, status, created_at) VALUES (?, 'user', 'active', 1)").run(`acct-extra-${i}`);
  }
  for (const hash of ["s1", "s2"]) {
    db.prepare("INSERT INTO session (session_id_hash, user_id, created_at, last_seen_at, expires_at) VALUES (?, 'acct-1', 1, 1, ?)").run(hash, Date.now() + 86_400_000);
  }
  return { dir, db };
}

const accountOf = (db: SqliteConnection) => db.prepare("SELECT id, role, status FROM user ORDER BY id").all();
const credentialOf = (db: SqliteConnection) =>
  db.prepare("SELECT username, password_hash AS hash, must_change_password AS mustChange FROM user_credential WHERE user_id = 'acct-1'").get() as
    | { username: string; hash: string; mustChange: number }
    | undefined;
const liveSessions = (db: SqliteConnection) => (db.prepare("SELECT count(*) AS n FROM session WHERE revoked_at IS NULL").get() as { n: number }).n;

/** The real data directory lock and database behind a scripted terminal, wired as the entry point wires them. */
function deps(terminal: ResetTerminal): ResetPasswordDeps {
  return {
    terminal,
    hasher,
    hasDatabase: (dataDir) => existsSync(dataDirLayout(dataDir).database),
    lockDataDir: (dataDir) => {
      try {
        return DataDirLock.acquire(dataDir);
      } catch (error) {
        if (error instanceof DataDirBusyError) return "busy";
        throw error;
      }
    },
    store: (dataDir) => {
      const layout = dataDirLayout(dataDir);
      return {
        schemaVersion: () => ({ found: readSchemaVersion(layout.database), latest: latestSchemaVersion(MIGRATIONS) }),
        open: () => {
          const { db } = openDatabase(layout.database, { backupDir: layout.backups });
          return { repository: new SqliteRepository(db), close: () => db.close() };
        },
      };
    },
  };
}

async function run(dir: string, terminal: ResetTerminal): Promise<number> {
  return runResetPasswordCommand(["--data-dir", dir], deps(terminal));
}

/** Runs `work` with stderr captured; returns what was written. */
async function stderrOf(work: () => Promise<unknown>): Promise<string> {
  const lines: string[] = [];
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    lines.push(String(chunk));
    return true;
  });
  try {
    await work();
  } finally {
    spy.mockRestore();
  }
  return lines.join("");
}

describe("reset-password", () => {
  it("sets the new password, keeps the account id and signs every session out; nothing secret is printed", async () => {
    const { dir, db } = await instance();
    const before = credentialOf(db);
    const terminal = scripted(["y", "short", NEW_PASSWORD, "different-password!", NEW_PASSWORD, NEW_PASSWORD]);
    expect(await run(dir, terminal)).toBe(0);
    const after = credentialOf(db);
    expect(after).toMatchObject({ username: "owner", mustChange: 0 });
    expect(await hasher.verify(after?.hash ?? "", NEW_PASSWORD)).toMatchObject({ valid: true });
    expect(await hasher.verify(after?.hash ?? "", OLD_PASSWORD)).toMatchObject({ valid: false });
    expect(accountOf(db)).toEqual([{ id: "acct-1", role: "admin", status: "active" }]);
    expect(liveSessions(db)).toBe(0);
    // Every password prompt hid its input; the output names neither the password nor any hash.
    expect(terminal.hidden).toHaveLength(5);
    const output = terminal.transcript.join("");
    expect(output).toContain(dir);
    expect(output).toContain("owner");
    for (const secret of [NEW_PASSWORD, OLD_PASSWORD, "short", "different-password!", after?.hash, before?.hash, "$argon2"]) {
      expect(output).not.toContain(secret);
    }
  });

  it("restores a suspended or demoted account to an active administrator", async () => {
    for (const account of [{ status: "suspended" }, { role: "user" }]) {
      const { dir, db } = await instance(account);
      expect(await run(dir, scripted(["y", NEW_PASSWORD, NEW_PASSWORD]))).toBe(0);
      expect(accountOf(db)).toEqual([{ id: "acct-1", role: "admin", status: "active" }]);
    }
  });

  it("asks for a login name when the account has no credential and writes one", async () => {
    const { dir, db } = await instance({ login: false });
    const terminal = scripted(["y", "x", "  Owner.Two ", NEW_PASSWORD, NEW_PASSWORD]);
    expect(await run(dir, terminal)).toBe(0);
    expect(credentialOf(db)).toMatchObject({ username: "owner.two", mustChange: 0 });
    expect(await hasher.verify(credentialOf(db)?.hash ?? "", NEW_PASSWORD)).toMatchObject({ valid: true });
  });

  it("changes nothing when interrupted with Ctrl+C at any prompt, or when the confirmation is declined", async () => {
    const scripts: Array<[Answer[], number]> = [
      [[CTRL_C], 130],
      [["y", CTRL_C], 130],
      [["y", NEW_PASSWORD, CTRL_C], 130],
      [["n"], 1],
      [[""], 1],
    ];
    for (const [answers, code] of scripts) {
      const { dir, db } = await instance();
      const before = { credential: credentialOf(db), accounts: accountOf(db), sessions: liveSessions(db) };
      expect(await run(dir, scripted(answers)), JSON.stringify(answers.map(String))).toBe(code);
      expect({ credential: credentialOf(db), accounts: accountOf(db), sessions: liveSessions(db) }).toEqual(before);
      // The data directory is free again.
      DataDirLock.acquire(dir).release();
    }
  });

  it("refuses without a terminal, without --data-dir, and on a directory without a database", async () => {
    const { dir } = await instance();
    const codes: number[] = [];
    const output = await stderrOf(async () => {
      codes.push(await run(dir, scripted([], false)));
      codes.push(await runResetPasswordCommand([], deps(scripted([]))));
      codes.push(await runResetPasswordCommand(["--data-dir"], deps(scripted([]))));
      codes.push(await runResetPasswordCommand(["--data-dir", dir, "--extra", "x"], deps(scripted([]))));
      codes.push(await run(tempDataDir("amber-reset-empty-"), scripted([])));
    });
    expect(codes).toEqual([2, 2, 2, 2, 1]);
    expect(output).toContain("terminal");
    expect(output).toContain("no Amber database");
    DataDirLock.acquire(dir).release();
  });

  it("refuses while a server holds the data directory", async () => {
    const { dir, db } = await instance();
    const lock = DataDirLock.acquire(dir);
    try {
      const terminal = scripted(["y", NEW_PASSWORD, NEW_PASSWORD]);
      let code = 0;
      expect(await stderrOf(async () => (code = await run(dir, terminal)))).toMatch(/running .*stop it first/);
      expect(code).toBe(1);
      expect(terminal.transcript).toEqual([]);
      expect(await hasher.verify(credentialOf(db)?.hash ?? "", OLD_PASSWORD)).toMatchObject({ valid: true });
    } finally {
      lock.release();
    }
  });

  it("refuses more than one account (naming them by id), no account, and another schema version", async () => {
    const many = await instance({}, 1);
    const terminal = scripted(["y"]);
    expect(await run(many.dir, terminal)).toBe(1);
    expect(terminal.transcript.join("")).toContain("acct-extra-0");
    expect(credentialOf(many.db)?.mustChange).toBe(1);

    const empty = tempDataDir("amber-reset-none-");
    database(empty);
    expect(await run(empty, scripted([]))).toBe(1);

    const old = await instance();
    old.db.pragma(`user_version = ${latestSchemaVersion(MIGRATIONS) - 1}`);
    const oldTerminal = scripted([]);
    expect(await run(old.dir, oldTerminal)).toBe(1);
    expect(oldTerminal.transcript.join("")).toMatch(/Start the server once to upgrade/);
    old.db.pragma(`user_version = ${latestSchemaVersion(MIGRATIONS)}`);
    expect(credentialOf(old.db)?.mustChange).toBe(1);
  });

  it("through the server entry point: refuses while the data directory is held, and without a terminal", async () => {
    const { dir, db } = await instance();
    const viaEntryPoint = async (): Promise<{ code: number | null; stderr: string }> => {
      const child = spawn(process.execPath, [MAIN, "reset-password", "--data-dir", dir], { stdio: ["pipe", "pipe", "pipe"] });
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
      child.stdin.end(`y\n${NEW_PASSWORD}\n${NEW_PASSWORD}\n`);
      const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));
      return { code, stderr };
    };
    const lock = DataDirLock.acquire(dir);
    const held = await viaEntryPoint();
    lock.release();
    expect(held.code).toBe(1);
    expect(held.stderr).toContain("running");
    const piped = await viaEntryPoint();
    expect(piped.code).toBe(2);
    expect(piped.stderr).toContain("terminal");
    expect(await hasher.verify(credentialOf(db)?.hash ?? "", OLD_PASSWORD)).toMatchObject({ valid: true });
  });
});
