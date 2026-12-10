import { afterEach, describe, expect, it } from "vitest";
import { Argon2PasswordHasher } from "../../../src/server/adapters/auth/server/password.ts";
import { ADMIN_PASSWORD_ENV, ADMIN_USERNAME_ENV, AuthService, ensureAdminBootstrap } from "../../../src/server/application/auth.ts";
import { PasswordHashLimiter } from "../../../src/server/application/password-hash-limiter.ts";
import { SessionRevocations } from "../../../src/server/application/session-revocations.ts";
import type { RequestPrincipal } from "../../../src/server/domain/user.ts";
import type { PasswordHasher } from "../../../src/server/ports/password-hasher.ts";
import { PASSWORD_MIN_LEN } from "../../../src/shared/defaults.ts";
import { createHarness, type Harness } from "../../fixtures/pipeline/harness.ts";
import { FAST_ARGON2 } from "../../fixtures/server/server-app.ts";

const open: Harness[] = [];
afterEach(async () => {
  for (const h of open.splice(0)) await h.close();
});

function setup() {
  const h = createHarness();
  open.push(h);
  // Before its first start a server has no account; the harness's own users would count as one.
  h.db.prepare("DELETE FROM user").run();
  return { h, hasher: new Argon2PasswordHasher(FAST_ARGON2) };
}

const PASSWORD = "p".repeat(PASSWORD_MIN_LEN);

describe("ensureAdminBootstrap", () => {
  it("creates the preset administrator once with a forced password change and removes the plaintext", async () => {
    const { h, hasher } = setup();
    const env: NodeJS.ProcessEnv = { [ADMIN_USERNAME_ENV]: " Root ", [ADMIN_PASSWORD_ENV]: PASSWORD, OTHER: "kept" };
    expect(await ensureAdminBootstrap({ repository: h.repository, hasher, env })).toBe("preset_admin_created");
    expect(env).toEqual({ OTHER: "kept" });
    const credential = h.repository.withTransaction((scope) => scope.users.findCredentialByUsername("root"));
    expect(credential?.mustChangePassword).toBe(true);
    expect(credential?.passwordHash).not.toContain(PASSWORD);
    expect(await hasher.verify(credential?.passwordHash ?? "", PASSWORD)).toMatchObject({ valid: true });
    expect(h.repository.withTransaction((scope) => scope.users.get(credential?.userId ?? ""))).toMatchObject({ role: "admin", status: "active" });

    // A later start with the variables still set changes nothing, but still drops them.
    const again: NodeJS.ProcessEnv = { [ADMIN_USERNAME_ENV]: "other", [ADMIN_PASSWORD_ENV]: PASSWORD };
    expect(await ensureAdminBootstrap({ repository: h.repository, hasher, env: again })).toBe("initialized");
    expect(again).toEqual({});
    expect(h.db.prepare("SELECT count(*) AS n FROM user_credential").get()).toEqual({ n: 1 });
  });

  it("leaves an instance with an account alone, even one without a login credential", async () => {
    const { h, hasher } = setup();
    h.db.prepare("INSERT INTO user (id, role, status, created_at) VALUES ('acct-1', 'admin', 'active', 1)").run();
    const env: NodeJS.ProcessEnv = { [ADMIN_USERNAME_ENV]: "root", [ADMIN_PASSWORD_ENV]: PASSWORD };
    expect(await ensureAdminBootstrap({ repository: h.repository, hasher, env })).toBe("initialized");
    expect(env).toEqual({});
    expect(h.db.prepare("SELECT count(*) AS n FROM user").get()).toEqual({ n: 1 });
  });

  it("asks for the wizard when nothing is preset", async () => {
    const { h, hasher } = setup();
    expect(await ensureAdminBootstrap({ repository: h.repository, hasher, env: {} })).toBe("setup_required");
  });

  it("fails start-up on an unacceptable preset without echoing it", async () => {
    for (const env of [
      { [ADMIN_USERNAME_ENV]: "root", [ADMIN_PASSWORD_ENV]: "p".repeat(PASSWORD_MIN_LEN - 1) },
      { [ADMIN_USERNAME_ENV]: "r", [ADMIN_PASSWORD_ENV]: PASSWORD },
      { [ADMIN_USERNAME_ENV]: "root" },
      { [ADMIN_PASSWORD_ENV]: PASSWORD },
    ]) {
      const { h, hasher } = setup();
      const error = await ensureAdminBootstrap({ repository: h.repository, hasher, env: { ...env } }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).not.toContain(PASSWORD.slice(0, PASSWORD_MIN_LEN - 1));
      expect(h.db.prepare("SELECT count(*) AS n FROM user_credential").get()).toEqual({ n: 0 });
    }
  });
});

/** A hasher whose next verification can be held open, so a test can act while it "runs". */
class GatedHasher implements PasswordHasher {
  private held: { entered: () => void; release: Promise<void> } | undefined;
  private readonly inner: PasswordHasher;
  constructor(inner: PasswordHasher) {
    this.inner = inner;
  }

  /** Holds the next `verify` after it started; resolves once it is held, with a release function. */
  holdNextVerify(): { entered: Promise<void>; release: () => void } {
    let release!: () => void;
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => (entered = resolve));
    this.held = { entered, release: new Promise<void>((resolve) => (release = resolve)) };
    return { entered: enteredPromise, release };
  }

  hash(password: string): Promise<string> {
    return this.inner.hash(password);
  }

  async verify(passwordHash: string, password: string) {
    const held = this.held;
    this.held = undefined;
    const verdict = await this.inner.verify(passwordHash, password);
    if (held !== undefined) {
      held.entered();
      await held.release;
    }
    return verdict;
  }
}

describe("AuthService races with credential changes", () => {
  const NEW_PASSWORD = "n".repeat(PASSWORD_MIN_LEN);

  async function withUser() {
    const { h, hasher: inner } = setup();
    const hasher = new GatedHasher(inner);
    const auth = new AuthService({ repository: h.repository, hasher, revocations: new SessionRevocations(), newId: h.newId });
    const userId = h.newId();
    const passwordHash = await inner.hash(PASSWORD);
    h.repository.withTransaction((scope) => {
      scope.users.insert({ id: userId, role: "admin", status: "active", createdAt: 1 });
      scope.users.putCredential({ userId, username: "alice", passwordHash, mustChangePassword: false });
    });
    const principal: RequestPrincipal = { userId, mode: "server", role: "admin", mustChangePassword: false };
    const sessionCount = () => (h.db.prepare("SELECT count(*) AS n FROM session").get() as { n: number }).n;
    return { h, inner, hasher, auth, userId, principal, sessionCount };
  }

  it("issues no session when the password changed while the login was verifying the old one", async () => {
    const { auth, hasher, principal, sessionCount } = await withUser();
    const gate = hasher.holdNextVerify();
    const login = auth.login({ username: "alice", password: PASSWORD }).catch((caught: unknown) => caught);
    await gate.entered;
    await auth.changePassword(principal, undefined, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
    gate.release();
    expect(await login).toMatchObject({ appError: { code: "unauthenticated.bad_credentials" } });
    expect(sessionCount()).toBe(0);
    // The new password works.
    await auth.login({ username: "alice", password: NEW_PASSWORD });
    expect(sessionCount()).toBe(1);
  });

  it("issues no session when the credential was deleted while the login was verifying it", async () => {
    const { h, auth, hasher, userId, sessionCount } = await withUser();
    const gate = hasher.holdNextVerify();
    const login = auth.login({ username: "alice", password: PASSWORD }).catch((caught: unknown) => caught);
    await gate.entered;
    h.db.prepare("DELETE FROM user_credential WHERE user_id = ?").run(userId);
    gate.release();
    expect(await login).toMatchObject({ appError: { code: "unauthenticated.bad_credentials" } });
    expect(sessionCount()).toBe(0);
  });

  it("refuses a password change whose own session was revoked while it hashed, changing nothing", async () => {
    const { h, inner, hasher, auth, principal, userId } = await withUser();
    h.repository.withTransaction((scope) => scope.sessions.insert({ sessionIdHash: "mine", userId, createdAt: Date.now(), lastSeenAt: Date.now(), expiresAt: Date.now() + 86_400_000 }));
    const gate = hasher.holdNextVerify();
    const change = auth.changePassword(principal, "mine", { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }).catch((caught: unknown) => caught);
    await gate.entered;
    auth.logout("mine");
    gate.release();
    expect(await change).toMatchObject({ appError: { class: "unauthenticated" } });
    const stored = h.repository.withTransaction((scope) => scope.users.getCredential(userId));
    expect(stored?.passwordHash).toBeDefined();
    expect(await inner.verify(stored?.passwordHash ?? "", PASSWORD)).toMatchObject({ valid: true });
  });

  it("refuses a password change whose own session expired while it hashed", async () => {
    const { h, hasher, principal, userId } = await withUser();
    const clock = { now: 1_000 };
    const auth = new AuthService({ repository: h.repository, hasher, revocations: new SessionRevocations(), newId: h.newId, now: () => clock.now });
    h.repository.withTransaction((scope) => scope.sessions.insert({ sessionIdHash: "mine", userId, createdAt: 1, lastSeenAt: 1, expiresAt: 2_000 }));
    const gate = hasher.holdNextVerify();
    const change = auth.changePassword(principal, "mine", { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }).catch((caught: unknown) => caught);
    await gate.entered;
    clock.now = 2_000;
    gate.release();
    expect(await change).toMatchObject({ appError: { class: "unauthenticated" } });
  });

  it("answers rate_limited when password hashing is saturated, and the admitted login still succeeds", async () => {
    const { h, hasher, sessionCount } = await withUser();
    const auth = new AuthService({
      repository: h.repository,
      hasher: new PasswordHashLimiter(hasher, { concurrency: 1, queueMax: 0 }),
      revocations: new SessionRevocations(),
      newId: h.newId,
    });
    const gate = hasher.holdNextVerify();
    const first = auth.login({ username: "alice", password: PASSWORD });
    await gate.entered;
    expect(await auth.login({ username: "alice", password: PASSWORD }).catch((caught: unknown) => caught)).toMatchObject({ appError: { class: "rate_limited" } });
    gate.release();
    await first;
    expect(sessionCount()).toBe(1);
  });

  it("lets only one of two concurrent password changes commit", async () => {
    const { h, inner, hasher, auth, principal } = await withUser();
    const gate = hasher.holdNextVerify();
    const first = auth.changePassword(principal, undefined, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }).catch((caught: unknown) => caught);
    await gate.entered;
    await auth.changePassword(principal, undefined, { currentPassword: PASSWORD, newPassword: "m".repeat(PASSWORD_MIN_LEN) });
    gate.release();
    expect(await first).toMatchObject({ appError: { class: "conflict" } });
    const stored = h.repository.withTransaction((scope) => scope.users.getCredential(principal.userId));
    expect(await inner.verify(stored?.passwordHash ?? "", "m".repeat(PASSWORD_MIN_LEN))).toMatchObject({ valid: true });
  });
});

describe("AuthService unknown usernames", () => {
  it("does not keep a refused placeholder hash, so a later unknown username still fails like a wrong password", async () => {
    const { h, hasher: inner } = setup();
    let refuseNext = true;
    const hasher: PasswordHasher = {
      hash: (password) => {
        if (refuseNext) {
          refuseNext = false;
          return Promise.reject(new Error("hash queue full"));
        }
        return inner.hash(password);
      },
      verify: (hash, password) => inner.verify(hash, password),
    };
    const auth = new AuthService({ repository: h.repository, hasher, revocations: new SessionRevocations(), newId: h.newId });
    const first = await auth.login({ username: "nobody", password: PASSWORD }).catch((caught: unknown) => caught);
    expect(first).toBeInstanceOf(Error);
    const second = await auth.login({ username: "nobody", password: PASSWORD }).catch((caught: unknown) => caught);
    expect(second).toMatchObject({ appError: { code: "unauthenticated.bad_credentials" } });
  });
});
