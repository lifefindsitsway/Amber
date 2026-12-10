import { resolve } from "node:path";
import { PASSWORD_MIN_LEN } from "../shared/defaults.ts";
import { isAcceptablePassword, normalizeUsername } from "./domain/user.ts";
import type { PasswordHasher } from "./ports/password-hasher.ts";
import type { Repository } from "./ports/repository.ts";

/** The operator's terminal; `ResetAborted` from a read means Ctrl+C (or end of input). */
export interface ResetTerminal {
  /** Both input and output are a terminal: nothing else may answer the questions. */
  readonly interactive: boolean;
  write(text: string): void;
  /** One line, echoed as typed. */
  ask(prompt: string): Promise<string>;
  /** One line, not echoed. */
  askHidden(prompt: string): Promise<string>;
}

export class ResetAborted extends Error {
  constructor() {
    super("aborted");
    this.name = "ResetAborted";
  }
}

/** The database of one data directory, as the command sees it. */
export interface ResetPasswordStore {
  /** `user_version` of the database, and the one this build writes. */
  schemaVersion(): { found: number; latest: number };
  /** Opens the database; only called when the versions match, so nothing is migrated. */
  open(): { repository: Repository; close(): void };
}

/** What the command runs on; the entry point wires the real adapters. */
export interface ResetPasswordDeps {
  terminal: ResetTerminal;
  hasher: PasswordHasher;
  /** Whether the directory holds an Amber database at all. */
  hasDatabase(dataDir: string): boolean;
  /** The data directory's process lock, taken without waiting; `busy` while a server holds it. */
  lockDataDir(dataDir: string): { release(): void } | "busy";
  store(dataDir: string): ResetPasswordStore;
  now?: () => number;
}

const USAGE = "usage: reset-password --data-dir <data directory>\n";

/**
 * `node server.js reset-password --data-dir <dir>`: the offline recovery of server mode's single
 * account, for an operator at the server's own terminal. There is no HTTP counterpart.
 *
 * It refuses to run on a directory without a database, while anything holds the data
 * directory (a running server), without a terminal, on a database of another schema version,
 * and unless the database has exactly one account. After a confirmation it asks for the new
 * password twice without echo (and for a login name when the account has none), then in one
 * transaction writes the credential, makes the account an active administrator and revokes
 * every session. Content, ids and the master
 * key stay untouched. Nothing is written before that transaction, so Ctrl+C at any prompt
 * leaves everything as it was; neither the password nor its hash is ever printed.
 *
 * Exit codes: 0 done, 1 refused or declined, 2 usage, 130 interrupted.
 */
export async function runResetPasswordCommand(argv: readonly string[], deps: ResetPasswordDeps): Promise<number> {
  const { terminal } = deps;
  const dataDirArg = argv.length === 2 && argv[0] === "--data-dir" && argv[1] !== "" ? argv[1] : undefined;
  if (dataDirArg === undefined) {
    process.stderr.write(USAGE);
    return 2;
  }
  const dataDir = resolve(dataDirArg);
  if (!deps.hasDatabase(dataDir)) {
    process.stderr.write(`no Amber database in ${dataDir}\n`);
    return 1;
  }
  const lock = deps.lockDataDir(dataDir);
  if (lock === "busy") {
    process.stderr.write(`the Amber server is running on ${dataDir}; stop it first, then run reset-password again\n`);
    return 1;
  }
  try {
    if (!terminal.interactive) {
      process.stderr.write("reset-password asks for the new password interactively; run it in a terminal\n");
      return 2;
    }
    return await resetWhileLocked(dataDir, deps);
  } catch (error) {
    if (error instanceof ResetAborted) {
      terminal.write("\nAborted; nothing was changed.\n");
      return 130;
    }
    throw error;
  } finally {
    lock.release();
  }
}

async function resetWhileLocked(dataDir: string, deps: ResetPasswordDeps): Promise<number> {
  const { terminal } = deps;
  const store = deps.store(dataDir);
  const { found, latest } = store.schemaVersion();
  if (found !== latest) {
    terminal.write(
      found < latest
        ? `The database is at schema version ${found}; this Amber expects ${latest}. Start the server once to upgrade it, stop it, then run reset-password again.\n`
        : `The database is at schema version ${found}, newer than this Amber (${latest}). Use the Amber version that wrote it.\n`,
    );
    return 1;
  }
  const { repository, close } = store.open();
  try {
    const { users, credential } = repository.withTransaction((scope) => {
      const all = scope.users.list();
      const only = all.length === 1 ? all[0] : undefined;
      return { users: all, credential: only === undefined ? undefined : scope.users.getCredential(only.id) };
    });
    if (users.length === 0) {
      terminal.write("The database has no account yet. Start the server and complete the first-run setup instead.\n");
      return 1;
    }
    if (users.length > 1) {
      terminal.write(
        `Server mode keeps exactly one account, but the database has ${users.length}: ${users.map((user) => user.id).join(", ")}. ` +
          "Remove the extra accounts with the previous Amber version first.\n",
      );
      return 1;
    }
    const user = users[0] as (typeof users)[number];
    terminal.write(`Data directory: ${dataDir}\n`);
    terminal.write(`Account: ${credential?.username ?? "(no login name)"} (id ${user.id}, ${user.role}, ${user.status})\n`);
    const confirmed = (await terminal.ask("Reset the password of this account? [y/N] ")).trim().toLowerCase();
    if (confirmed !== "y" && confirmed !== "yes") {
      terminal.write("Nothing was changed.\n");
      return 1;
    }
    const username = credential?.username ?? (await askUsername(terminal));
    const password = await askNewPassword(terminal);
    const passwordHash = await deps.hasher.hash(password);
    const now = (deps.now ?? Date.now)();
    const revoked = repository.withTransaction((scope) => {
      const current = scope.users.list();
      if (current.length !== 1 || current[0]?.id !== user.id) {
        throw new Error("the accounts changed while reset-password was running");
      }
      scope.users.putCredential({ userId: user.id, username, passwordHash, mustChangePassword: false });
      scope.users.update({ ...(current[0] as typeof user), role: "admin", status: "active" });
      return scope.sessions.revokeAllOf(user.id, now);
    });
    terminal.write(`Done. ${username} can log in with the new password; ${revoked.length} session(s) were signed out.\n`);
    return 0;
  } finally {
    close();
  }
}

async function askUsername(terminal: ResetTerminal): Promise<string> {
  terminal.write("The account has no login name.\n");
  for (;;) {
    const username = normalizeUsername(await terminal.ask("Login name: "));
    if (username !== undefined) {
      return username;
    }
    terminal.write("A login name is 3–32 characters of a–z, 0–9, '.', '_' or '-'. Try again.\n");
  }
}

async function askNewPassword(terminal: ResetTerminal): Promise<string> {
  for (;;) {
    const password = await terminal.askHidden("New password: ");
    if (!isAcceptablePassword(password)) {
      terminal.write(`The password needs at least ${PASSWORD_MIN_LEN} characters. Try again.\n`);
      continue;
    }
    if ((await terminal.askHidden("Repeat the new password: ")) === password) {
      return password;
    }
    terminal.write("The two entries differ. Try again.\n");
  }
}

const CTRL_C = "\u0003";
const CTRL_D = "\u0004";
const BACKSPACES = new Set(["\u007f", "\b"]);

/** The process's own terminal, read in raw mode one line at a time. */
export function processTerminal(): ResetTerminal {
  const input = process.stdin;
  const output = process.stdout;
  const readLine = (prompt: string, echo: boolean): Promise<string> =>
    new Promise((resolveLine, reject) => {
      output.write(prompt);
      let line = "";
      const finish = (error?: Error): void => {
        input.off("data", onData);
        input.setRawMode(false);
        input.pause();
        output.write("\n");
        if (error === undefined) resolveLine(line);
        else reject(error);
      };
      const onData = (chunk: Buffer): void => {
        for (const char of chunk.toString("utf8")) {
          if (char === CTRL_C || (char === CTRL_D && line === "")) {
            finish(new ResetAborted());
            return;
          }
          if (char === "\r" || char === "\n") {
            finish();
            return;
          }
          if (BACKSPACES.has(char)) {
            if (line.length > 0) {
              line = [...line].slice(0, -1).join("");
              if (echo) output.write("\b \b");
            }
            continue;
          }
          line += char;
          if (echo) output.write(char);
        }
      };
      input.setRawMode(true);
      input.resume();
      input.on("data", onData);
    });
  return {
    interactive: input.isTTY === true && output.isTTY === true,
    write: (text) => void output.write(text),
    ask: (prompt) => readLine(prompt, true),
    askHidden: (prompt) => readLine(prompt, false),
  };
}
