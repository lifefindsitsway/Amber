import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { amberError } from "../../../../src/server/domain/errors.ts";
import { ServerAuthAdapter } from "../../../../src/server/adapters/auth/server/index.ts";
import { Argon2PasswordHasher } from "../../../../src/server/adapters/auth/server/password.ts";
import { BilibiliHostLogin } from "../../../../src/server/adapters/platform/bilibili/host-login.ts";
import { BilibiliQrLogin } from "../../../../src/server/adapters/platform/bilibili/qr-login.ts";
import { XiaohongshuHostLogin } from "../../../../src/server/adapters/platform/xiaohongshu/host-login.ts";
import { buildApp } from "../../../../src/server/app.ts";
import { AuthService } from "../../../../src/server/application/auth.ts";
import { PlatformAccountService } from "../../../../src/server/application/platform-accounts.ts";
import { PlatformHostLoginService } from "../../../../src/server/application/platform-host-login.ts";
import { PlatformQrLoginService } from "../../../../src/server/application/platform-qr-login.ts";
import { PlatformRegistry } from "../../../../src/server/application/platforms.ts";
import { SessionRevocations } from "../../../../src/server/application/session-revocations.ts";
import { LoginRateLimiter } from "../../../../src/server/api/login-rate-limit.ts";
import type { HostBrowser, HostBrowserAvailability, HostBrowserSession } from "../../../../src/server/ports/host-browser.ts";
import { HOST_BROWSER_LOGIN_POLL_MS, QR_POLL_INTERVAL_MS } from "../../../../src/shared/defaults.ts";
import { GENERATE, POLL_CONFIRMED, QR_KEY, QR_URL } from "../../../fixtures/platform/bilibili-qr.ts";
import { ScriptedHttp } from "../../../fixtures/platform/scripted-io.ts";
import { BOB_TOKEN, createHarness, gate, LOCAL, LOCAL_TOKEN, silentLogger, type Harness } from "../../../fixtures/pipeline/harness.ts";
import { cookieOf, createServerApp, CSRF_HEADERS, FAST_ARGON2, PASSWORD, PUBLIC_ORIGIN, type ServerApp } from "../../../fixtures/server/server-app.ts";
import { countRows } from "../../../tools/sqlite.ts";

// A distinctive cookie name so its plaintext can be searched for in responses and logs.
const COOKIE = "amber_test_cookie=<placeholder>";
const auth = { authorization: `Bearer ${LOCAL_TOKEN}` };
const bob = { authorization: `Bearer ${BOB_TOKEN}` };
const open: Harness[] = [];
afterEach(async () => {
  for (const created of open.splice(0)) await created.close();
});

async function setup() {
  const h = createHarness();
  open.push(h);
  const lines: string[] = [];
  const { app } = await h.app({ log: { write: (line) => void lines.push(line) } });
  return { h, app, lines };
}

describe("/api/platform-accounts", () => {
  it("lists the login platforms, stores cookies as unknown, checks them and deletes the account", async () => {
    const { h, app } = await setup();
    const empty = await app.inject({ method: "GET", url: "/api/platform-accounts", headers: auth });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual({
      accounts: [
        { platform: "bilibili", credentialStatus: "missing", hasCredential: false },
        { platform: "youtube", credentialStatus: "missing", hasCredential: false },
        { platform: "xiaohongshu", credentialStatus: "missing", hasCredential: false },
      ],
      // The desktop client reads YouTube's login from a browser; its login windows come from the desktop bridge.
      methods: { hostLogin: [], browserCookies: ["youtube"], qrLogin: [] },
    });

    const put = await app.inject({ method: "PUT", url: "/api/platform-accounts/bilibili/cookies", headers: auth, payload: { value: COOKIE } });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toEqual({ platform: "bilibili", credentialStatus: "configured", hasCredential: true, status: "unknown" });
    expect(h.platforms.bilibili.callsOf("checkCredential")).toEqual([]);

    h.platforms.bilibili.credentialStatus = "expired";
    const check = await app.inject({ method: "POST", url: "/api/platform-accounts/bilibili/check", headers: auth });
    expect(check.statusCode).toBe(200);
    expect(check.json()).toEqual({ status: "expired" });
    const listed = await app.inject({ method: "GET", url: "/api/platform-accounts", headers: auth });
    expect(listed.json().accounts[0]).toMatchObject({ platform: "bilibili", status: "expired", checkedAt: expect.any(Number) });

    // Another user sees and can remove nothing of it.
    expect((await app.inject({ method: "GET", url: "/api/platform-accounts", headers: bob })).json().accounts[0].hasCredential).toBe(false);
    expect((await app.inject({ method: "DELETE", url: "/api/platform-accounts/bilibili", headers: bob })).statusCode).toBe(404);

    const deleted = await app.inject({ method: "DELETE", url: "/api/platform-accounts/bilibili", headers: auth });
    expect(deleted.statusCode).toBe(204);
    expect(deleted.body).toBe("");
    expect(countRows(h.db, "secret")).toBe(0);
    expect((await app.inject({ method: "DELETE", url: "/api/platform-accounts/bilibili", headers: auth })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: "/api/platform-accounts/bilibili/check", headers: auth })).statusCode).toBe(404);
  });

  it("imports a Xiaohongshu login from cookies.txt or a Cookie header and answers only hasCredential", async () => {
    const { h, app, lines } = await setup();
    const cookiesTxt = "# Netscape HTTP Cookie File\n.xiaohongshu.com\tTRUE\t/\tTRUE\t0\tamber_test_cookie\t<placeholder>\n.example.com\tTRUE\t/\tTRUE\t0\tforeign_cookie\t<placeholder>\n";
    for (const value of [cookiesTxt, `Cookie: ${COOKIE}`]) {
      const put = await app.inject({ method: "PUT", url: "/api/platform-accounts/xiaohongshu/cookies", headers: auth, payload: { value } });
      expect(put.statusCode).toBe(200);
      expect(put.json()).toEqual({ platform: "xiaohongshu", credentialStatus: "configured", hasCredential: true, status: "unknown" });
      expect(put.body).not.toContain("amber_test_cookie");
      expect(put.body).not.toContain("<placeholder>");
    }
    const stored = (await h.platformAccounts.credentialFor(LOCAL.userId, "xiaohongshu")?.cookies()) ?? "";
    expect(stored).toContain(".xiaohongshu.com");
    expect(stored).not.toContain("foreign_cookie");
    const listed = await app.inject({ method: "GET", url: "/api/platform-accounts", headers: auth });
    expect(listed.json().accounts[2]).toEqual({ platform: "xiaohongshu", credentialStatus: "configured", hasCredential: true, status: "unknown" });
    expect(listed.body).not.toContain("<placeholder>");
    expect(lines.join("\n")).not.toContain("amber_test_cookie");
    expect(countRows(h.db, "secret")).toBe(1);
  });

  it("answers 404 for a platform Amber does not support", async () => {
    const { app } = await setup();
    for (const request of [
      { method: "PUT" as const, url: "/api/platform-accounts/vimeo/cookies", payload: { value: COOKIE } },
      { method: "POST" as const, url: "/api/platform-accounts/vimeo/check" },
      { method: "DELETE" as const, url: "/api/platform-accounts/vimeo" },
    ]) {
      const response = await app.inject({ ...request, headers: auth });
      expect(response.statusCode, request.url).toBe(404);
      expect(response.json().error.class).toBe("not_found");
    }
  });

  it("answers 404 for a supported platform without login support, like an unknown one", async () => {
    const { app } = await setup();
    for (const request of [
      { method: "PUT" as const, url: "/api/platform-accounts/douyin/cookies", payload: { value: COOKIE } },
      { method: "POST" as const, url: "/api/platform-accounts/douyin/check" },
      { method: "DELETE" as const, url: "/api/platform-accounts/douyin" },
    ]) {
      const response = await app.inject({ ...request, headers: auth });
      expect(response.statusCode, request.url).toBe(404);
      expect(response.json().error.class).toBe("not_found");
    }
  });

  it("rejects malformed cookie bodies and cookie text without the platform's domains", async () => {
    const { app } = await setup();
    for (const payload of [{}, { value: "" }, { value: COOKIE, extra: true }]) {
      const response = await app.inject({ method: "PUT", url: "/api/platform-accounts/bilibili/cookies", headers: auth, payload });
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
    }
    const foreign = "# Netscape HTTP Cookie File\n.example.com\tTRUE\t/\tTRUE\t0\tamber_test_cookie\t<placeholder>\n";
    const response = await app.inject({ method: "PUT", url: "/api/platform-accounts/bilibili/cookies", headers: auth, payload: { value: foreign } });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe("invalid_request.cookie_format");
    expect(response.body).not.toContain("amber_test_cookie");
  });

  it("maps a failed check to its error without touching the stored status", async () => {
    const { h, app } = await setup();
    await app.inject({ method: "PUT", url: "/api/platform-accounts/bilibili/cookies", headers: auth, payload: { value: COOKIE } });
    h.platforms.bilibili.checkCredential = async () => Promise.reject(amberError("source_unreachable", "scripted"));
    const response = await app.inject({ method: "POST", url: "/api/platform-accounts/bilibili/check", headers: auth });
    expect(response.statusCode).toBe(422);
    expect(response.json().error.class).toBe("source_unreachable");
    expect((await app.inject({ method: "GET", url: "/api/platform-accounts", headers: auth })).json().accounts[0].status).toBe("unknown");
  });

  it("never echoes the cookie in responses or logs", async () => {
    const { h, app, lines } = await setup();
    const responses = [
      await app.inject({ method: "PUT", url: "/api/platform-accounts/bilibili/cookies", headers: auth, payload: { value: COOKIE } }),
      await app.inject({ method: "PUT", url: "/api/platform-accounts/youtube/cookies", headers: auth, payload: { value: COOKIE } }),
      await app.inject({ method: "POST", url: "/api/platform-accounts/bilibili/check", headers: auth }),
      await app.inject({ method: "GET", url: "/api/platform-accounts", headers: auth }),
    ];
    for (const response of responses) {
      expect(response.statusCode).toBe(200);
      expect(response.body).not.toContain("amber_test_cookie");
      expect(response.body).not.toContain("<placeholder>");
    }
    expect(h.platforms.bilibili.callsOf("checkCredential")).toEqual([{ method: "checkCredential", target: "", withAuth: true }]);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join("\n")).not.toContain("amber_test_cookie");
    expect(lines.join("\n")).not.toContain("<placeholder>");
  });
});

describe("/api/platform-accounts/bilibili/qr", () => {
  const servers: ServerApp[] = [];
  afterEach(async () => {
    for (const server of servers.splice(0)) await server.close();
  });

  async function serverSetup() {
    const lines: string[] = [];
    const http = new ScriptedHttp((request) => (new URL(request.url).pathname.endsWith("/generate") ? GENERATE : POLL_CONFIRMED));
    const s = await createServerApp({
      log: { write: (line) => void lines.push(line) },
      platformQrLogin: (h, clock) =>
        new PlatformQrLoginService({ logins: [new BilibiliQrLogin({ http, now: () => clock.now })], accounts: h.platformAccounts, now: () => clock.now }),
    });
    servers.push(s);
    await s.addUser("alice");
    await s.addUser("bob");
    return { s, lines, alice: { ...CSRF_HEADERS, cookie: await s.login("alice") }, bob: { ...CSRF_HEADERS, cookie: await s.login("bob") } };
  }

  it("starts an attempt and reports it confirmed once the platform hands the login over (server mode)", async () => {
    const { s, lines, alice } = await serverSetup();
    const started = await s.app.inject({ method: "POST", url: "/api/platform-accounts/bilibili/qr", headers: alice });
    expect(started.statusCode).toBe(200);
    const { attemptId, qrUrl, expiresAt } = started.json();
    expect(qrUrl).toBe(QR_URL);
    expect(expiresAt).toBeGreaterThan(s.clock.now);

    s.clock.now += QR_POLL_INTERVAL_MS;
    const polled = await s.app.inject({ method: "GET", url: `/api/platform-accounts/bilibili/qr/${attemptId}`, headers: alice });
    expect(polled.statusCode).toBe(200);
    expect(polled.json()).toEqual({ status: "confirmed" });
    const listed = await s.app.inject({ method: "GET", url: "/api/platform-accounts", headers: alice });
    expect(listed.json().accounts[0]).toMatchObject({ platform: "bilibili", hasCredential: true, status: "valid" });
    expect(listed.body).not.toContain("SESSDATA");

    // The login token in the code and the cookies stay out of the logs.
    const logged = lines.join("\n");
    expect(logged).not.toContain(QR_KEY);
    expect(logged).not.toContain("SESSDATA");
  });

  it("hides one user's attempt from another", async () => {
    const { s, alice, bob } = await serverSetup();
    const { attemptId } = (await s.app.inject({ method: "POST", url: "/api/platform-accounts/bilibili/qr", headers: alice })).json();
    const foreign = await s.app.inject({ method: "GET", url: `/api/platform-accounts/bilibili/qr/${attemptId}`, headers: bob });
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json().error.class).toBe("not_found");
    const listed = await s.app.inject({ method: "GET", url: "/api/platform-accounts", headers: bob });
    expect(listed.json().accounts[0].hasCredential).toBe(false);
  });

  it("does not exist in local mode", async () => {
    const { app } = await setup();
    expect((await app.inject({ method: "POST", url: "/api/platform-accounts/bilibili/qr", headers: auth })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/api/platform-accounts/bilibili/qr/01UNKNOWNATTEMPT0000000000", headers: auth })).statusCode).toBe(404);
  });
});

describe("PUT /api/platform-accounts/:platform/cookies with confirm", () => {
  it("stores what the platform confirms as valid and, where the cookies prove a login, what it cannot judge as unknown", async () => {
    const { h, app } = await setup();
    const valid = await app.inject({ method: "PUT", url: "/api/platform-accounts/xiaohongshu/cookies", headers: auth, payload: { value: COOKIE, confirm: true } });
    expect(valid.statusCode).toBe(200);
    expect(valid.json()).toMatchObject({ platform: "xiaohongshu", hasCredential: true, status: "valid", checkedAt: expect.any(Number) });
    h.platforms.bilibili.credentialStatus = "unknown";
    const unknown = await app.inject({ method: "PUT", url: "/api/platform-accounts/bilibili/cookies", headers: auth, payload: { value: COOKIE, confirm: true } });
    expect(unknown.json()).toEqual({ platform: "bilibili", credentialStatus: "configured", hasCredential: true, status: "unknown" });
    expect(h.platforms.bilibili.callsOf("checkCredential")).toHaveLength(1);
    expect(unknown.body).not.toContain("placeholder");
  });

  it("answers 409 conflict and stores nothing when the login is removed while the platform confirms the candidate", async () => {
    const { h, app } = await setup();
    await app.inject({ method: "PUT", url: "/api/platform-accounts/bilibili/cookies", headers: auth, payload: { value: COOKIE } });
    const release = gate();
    let asked = false;
    h.platforms.bilibili.checkCredential = async () => {
      asked = true;
      await release.promise;
      return "valid";
    };
    const confirming = app.inject({ method: "PUT", url: "/api/platform-accounts/bilibili/cookies", headers: auth, payload: { value: COOKIE, confirm: true } });
    while (!asked) await new Promise((resolve) => setImmediate(resolve));
    expect((await app.inject({ method: "DELETE", url: "/api/platform-accounts/bilibili", headers: auth })).statusCode).toBe(204);
    release.open();
    const response = await confirming;
    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe("conflict");
    expect(h.repository.withTransaction((scope) => scope.platformAccounts.get(LOCAL.userId, "bilibili"))).toBeUndefined();
  });

  it("answers 409 login_not_confirmed and keeps the existing login when the platform turns the cookies down", async () => {
    const { h, app } = await setup();
    await app.inject({ method: "PUT", url: "/api/platform-accounts/bilibili/cookies", headers: auth, payload: { value: COOKIE } });
    const before = h.repository.withTransaction((scope) => scope.platformAccounts.get(LOCAL.userId, "bilibili"));
    const stored = await h.platformAccounts.credentialFor(LOCAL.userId, "bilibili")?.cookies();
    h.platforms.bilibili.credentialStatus = "expired";
    const refused = await app.inject({ method: "PUT", url: "/api/platform-accounts/bilibili/cookies", headers: auth, payload: { value: "amber_candidate=<placeholder>", confirm: true } });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.code).toBe("conflict.login_not_confirmed");
    expect(refused.body).not.toContain("amber_candidate");
    expect(h.repository.withTransaction((scope) => scope.platformAccounts.get(LOCAL.userId, "bilibili"))).toEqual(before);
    expect(await h.platformAccounts.credentialFor(LOCAL.userId, "bilibili")?.cookies()).toBe(stored);
    // Only `true` asks for confirmation; anything else is a malformed body.
    for (const confirm of [false, "true", 1]) {
      const response = await app.inject({ method: "PUT", url: "/api/platform-accounts/bilibili/cookies", headers: auth, payload: { value: COOKIE, confirm } });
      expect(response.statusCode, String(confirm)).toBe(400);
    }
  });
});

/** A host browser whose windows never write a cookie; enough to drive the routes. */
class IdleHostBrowser implements HostBrowser {
  available: HostBrowserAvailability = { ok: true };
  readonly windows: Array<{ id: string; closed: boolean }> = [];

  availability(): HostBrowserAvailability {
    return this.available;
  }

  async open(attemptId: string): Promise<HostBrowserSession> {
    const window = { id: attemptId, closed: false };
    this.windows.push(window);
    let exit: () => void = () => undefined;
    const exited = new Promise<void>((resolve) => {
      exit = resolve;
    });
    return {
      cookieSnapshot: async () => [],
      exportCookies: async () => Promise.reject(amberError("browser_cookies_unavailable", "scripted")),
      exited,
      hasExited: () => window.closed,
      close: async () => {
        window.closed = true;
        exit();
      },
    };
  }

  async sweep(): Promise<void> {}
}

describe("the host-browser login and reading the host's browser (server mode)", () => {
  const stacks: Array<{ close(): Promise<void> }> = [];
  afterEach(async () => {
    for (const stack of stacks.splice(0)) await stack.close();
  });

  /** A server-mode app with QR login, and with the host-browser routes when the switch is on. */
  async function serverStack(options: { hostBrowser: boolean }) {
    const h = createHarness();
    const revocations = new SessionRevocations();
    const hasher = new Argon2PasswordHasher(FAST_ARGON2);
    const authService = new AuthService({ repository: h.repository, hasher, revocations, newId: h.newId });
    const adapter = new ServerAuthAdapter({ repository: h.repository, revocations });
    const browser = new IdleHostBrowser();
    const registry = new PlatformRegistry([h.platforms.bilibili, h.platforms.youtube, h.platforms.xiaohongshu, h.platforms.douyin]);
    const http = new ScriptedHttp((request) => (new URL(request.url).pathname.endsWith("/generate") ? GENERATE : POLL_CONFIRMED));
    const clock = { now: 1_800_000_000_000 };
    // As composed: a Xiaohongshu candidate is confirmed only by `valid`, since visitors hold the same cookies.
    const accounts = new PlatformAccountService({ repository: h.repository, secrets: h.secrets, platforms: registry, confirmRequiresValid: ["xiaohongshu"], newId: h.newId });
    const qr = new PlatformQrLoginService({ logins: [new BilibiliQrLogin({ http, now: () => clock.now })], accounts, now: () => clock.now });
    const hostLogin = options.hostBrowser
      ? new PlatformHostLoginService({ browser, logins: [new BilibiliHostLogin(), new XiaohongshuHostLogin()], accounts, platforms: registry, logger: silentLogger })
      : undefined;
    const { app } = await buildApp({
      mode: "server",
      auth: adapter,
      serverAuth: { service: authService, publicOrigin: PUBLIC_ORIGIN, loginLimiter: new LoginRateLimiter() },
      bus: h.bus,
      tasks: h.tasks,
      instanceSettings: h.settings,
      platformAccounts: accounts,
      platformQrLogin: qr,
      ...(hostLogin === undefined ? {} : { platformHostLogin: hostLogin }),
      version: "0.0.0-test",
      log: false,
    });
    const addUser = async (username: string, role: "admin" | "user") => {
      const id = h.newId();
      const passwordHash = await hasher.hash(PASSWORD);
      h.repository.withTransaction((scope) => {
        scope.users.insert({ id, role, status: "active", createdAt: 1 });
        scope.users.putCredential({ userId: id, username, passwordHash, mustChangePassword: false });
      });
      return id;
    };
    const login = async (username: string) => {
      const response = await app.inject({ method: "POST", url: "/api/auth/login", headers: CSRF_HEADERS, payload: { username, password: PASSWORD } });
      if (response.statusCode !== 200) throw new Error(`login failed: ${response.statusCode}`);
      return { ...CSRF_HEADERS, cookie: cookieOf(response) };
    };
    const stack = {
      h,
      accounts,
      app,
      browser,
      clock,
      hostLogin,
      adminId: await addUser("root", "admin"),
      memberId: await addUser("member", "user"),
      admin: await login("root"),
      member: await login("member"),
      login,
      async close() {
        await hostLogin?.close();
        await app.close();
        await h.close();
      },
    };
    stacks.push(stack);
    return stack;
  }

  /** As a browser at the host sends it: a loopback peer, a loopback Host and no proxy headers. */
  const LOCAL_HOST = { host: "localhost:4191" };
  const send = (
    app: FastifyInstance,
    method: "GET" | "POST" | "DELETE",
    url: string,
    headers: Record<string, string>,
    extra: Pick<InjectOptions, "remoteAddress" | "payload"> = {},
  ): Promise<LightMyRequestResponse> => app.inject({ method, url, headers: { ...LOCAL_HOST, ...headers }, ...extra });

  it("does not exist while the switch is off: no host login, no reading the host's browser, QR login only", async () => {
    const s = await serverStack({ hostBrowser: false });
    for (const [method, url] of [
      ["POST", "/api/platform-accounts/bilibili/host-login"],
      ["GET", "/api/platform-accounts/bilibili/host-login/01UNKNOWNATTEMPT0000000000"],
      ["DELETE", "/api/platform-accounts/bilibili/host-login/01UNKNOWNATTEMPT0000000000"],
      ["POST", "/api/platform-accounts/youtube/import-browser"],
    ] as const) {
      expect((await send(s.app, method, url, s.admin)).statusCode, `${method} ${url}`).toBe(404);
    }
    const listed = await send(s.app, "GET", "/api/platform-accounts", s.admin);
    expect(listed.json().methods).toEqual({ hostLogin: [], browserCookies: [], qrLogin: ["bilibili"] });
  });

  it("names the methods per request: host login at the host, reading its browser for an administrator there", async () => {
    const s = await serverStack({ hostBrowser: true });
    expect((await send(s.app, "GET", "/api/platform-accounts", s.admin)).json().methods).toEqual({
      hostLogin: ["bilibili", "xiaohongshu"],
      browserCookies: ["youtube"],
      qrLogin: ["bilibili"],
    });
    expect((await send(s.app, "GET", "/api/platform-accounts", s.member)).json().methods).toEqual({
      hostLogin: ["bilibili", "xiaohongshu"],
      browserCookies: [],
      qrLogin: ["bilibili"],
    });
    // From anywhere else only QR login is left.
    for (const [name, headers, remoteAddress] of [
      ["forwarded", { "x-forwarded-for": "192.0.2.7" }, undefined],
      ["host", { host: "evil.com" }, undefined],
      ["peer", {}, "192.168.1.20"],
    ] as const) {
      const listed = await send(s.app, "GET", "/api/platform-accounts", { ...s.admin, ...headers }, remoteAddress === undefined ? {} : { remoteAddress });
      expect(listed.json().methods, name).toEqual({ hostLogin: [], browserCookies: [], qrLogin: ["bilibili"] });
    }
  });

  it("refuses every host-browser route with 403 remote_client unless the request comes from the host", async () => {
    const s = await serverStack({ hostBrowser: true });
    const { attemptId } = (await send(s.app, "POST", "/api/platform-accounts/bilibili/host-login", s.member)).json();
    for (const [name, headers, remoteAddress] of [
      ["x-forwarded-for", { "x-forwarded-for": "127.0.0.1" }, undefined],
      ["forwarded", { forwarded: "for=127.0.0.1" }, undefined],
      ["x-real-ip", { "x-real-ip": "127.0.0.1" }, undefined],
      ["host evil", { host: "evil.com" }, undefined],
      ["host lan", { host: "192.168.1.5:4191" }, undefined],
      ["peer", {}, "192.168.1.20"],
    ] as const) {
      for (const [method, url, who] of [
        ["POST", "/api/platform-accounts/xiaohongshu/host-login", s.member],
        ["GET", `/api/platform-accounts/bilibili/host-login/${attemptId}`, s.member],
        ["DELETE", `/api/platform-accounts/bilibili/host-login/${attemptId}`, s.member],
        // Even for a platform without host login, and before anything else is looked at.
        ["POST", "/api/platform-accounts/douyin/host-login", s.member],
        ["POST", "/api/platform-accounts/youtube/import-browser", s.admin],
      ] as const) {
        const response = await send(s.app, method, url, { ...who, ...headers }, remoteAddress === undefined ? {} : { remoteAddress });
        expect(response.statusCode, `${name} ${method} ${url}`).toBe(403);
        expect(response.json().error.code, `${name} ${method} ${url}`).toBe("forbidden.remote_client");
      }
    }
    // The attempt went on untouched.
    expect((await send(s.app, "GET", `/api/platform-accounts/bilibili/host-login/${attemptId}`, s.member)).json()).toEqual({ status: "waiting" });
    expect(s.browser.windows).toHaveLength(1);
  });

  it("starts, reports and cancels an attempt, hidden from other users", async () => {
    const s = await serverStack({ hostBrowser: true });
    const started = await send(s.app, "POST", "/api/platform-accounts/bilibili/host-login", s.member);
    expect(started.statusCode).toBe(200);
    const { attemptId, expiresAt } = started.json();
    expect(typeof attemptId).toBe("string");
    expect(expiresAt).toBeGreaterThan(Date.now());
    expect((await send(s.app, "GET", `/api/platform-accounts/bilibili/host-login/${attemptId}`, s.member)).json()).toEqual({ status: "waiting" });
    expect((await send(s.app, "GET", `/api/platform-accounts/bilibili/host-login/${attemptId}`, s.admin)).statusCode).toBe(404);
    expect((await send(s.app, "DELETE", `/api/platform-accounts/bilibili/host-login/${attemptId}`, s.admin)).statusCode).toBe(404);
    expect((await send(s.app, "GET", "/api/platform-accounts/bilibili/host-login/01UNKNOWNATTEMPT0000000000", s.member)).statusCode).toBe(404);

    const cancelled = await send(s.app, "DELETE", `/api/platform-accounts/bilibili/host-login/${attemptId}`, s.member);
    expect(cancelled.statusCode).toBe(204);
    expect(s.browser.windows[0]?.closed).toBe(true);
    expect((await send(s.app, "GET", `/api/platform-accounts/bilibili/host-login/${attemptId}`, s.member)).json()).toEqual({ status: "cancelled" });
  });

  it("answers 404 for platforms without host login and 409 while the window is taken or the browser unusable", async () => {
    const s = await serverStack({ hostBrowser: true });
    for (const platform of ["youtube", "douyin", "vimeo"]) {
      const response = await send(s.app, "POST", `/api/platform-accounts/${platform}/host-login`, s.member);
      expect(response.statusCode, platform).toBe(404);
    }
    await send(s.app, "POST", "/api/platform-accounts/bilibili/host-login", s.member);
    const busy = await send(s.app, "POST", "/api/platform-accounts/bilibili/host-login", s.admin);
    expect(busy.statusCode).toBe(409);
    expect(busy.json().error.code).toBe("conflict.host_browser_busy");
    await s.hostLogin?.close();

    const t = await serverStack({ hostBrowser: true });
    t.browser.available = { ok: false, reason: "no_browser" };
    const unavailable = await send(t.app, "POST", "/api/platform-accounts/bilibili/host-login", t.member);
    expect(unavailable.statusCode).toBe(409);
    expect(unavailable.json().error).toMatchObject({ code: "conflict.host_browser_unavailable", details: { reason: "no_browser" } });
  });

  it("ends a host login whose session logged out; the login it was waiting for is never stored", async () => {
    const s = await serverStack({ hostBrowser: true });
    const other = await s.login("member");
    const { attemptId } = (await send(s.app, "POST", "/api/platform-accounts/bilibili/host-login", s.member)).json();
    expect((await send(s.app, "POST", "/api/auth/logout", s.member)).statusCode).toBe(204);
    await new Promise((resolve) => setTimeout(resolve, HOST_BROWSER_LOGIN_POLL_MS + 300));
    expect((await send(s.app, "GET", `/api/platform-accounts/bilibili/host-login/${attemptId}`, other)).json()).toEqual({ status: "cancelled" });
    expect(s.browser.windows[0]?.closed).toBe(true);
  });

  it("drops a QR confirmation that arrives after the session that started it logged out", async () => {
    const s = await serverStack({ hostBrowser: false });
    const other = await s.login("member");
    const { attemptId } = (await send(s.app, "POST", "/api/platform-accounts/bilibili/qr", s.member)).json();
    await send(s.app, "POST", "/api/auth/logout", s.member);
    s.clock.now += QR_POLL_INTERVAL_MS;
    expect((await send(s.app, "GET", `/api/platform-accounts/bilibili/qr/${attemptId}`, other)).json()).toEqual({ status: "expired" });
    expect(s.h.repository.withTransaction((scope) => scope.platformAccounts.get(s.memberId, "bilibili"))).toBeUndefined();
  });

  it("refuses a Xiaohongshu candidate the platform cannot judge, keeping the existing login", async () => {
    const s = await serverStack({ hostBrowser: false });
    const put = (payload: object) =>
      s.app.inject({ method: "PUT", url: "/api/platform-accounts/xiaohongshu/cookies", headers: { ...LOCAL_HOST, ...s.member }, payload });
    expect((await put({ value: COOKIE })).statusCode).toBe(200);
    const before = s.h.repository.withTransaction((scope) => scope.platformAccounts.get(s.memberId, "xiaohongshu"));
    const stored = await s.accounts.credentialFor(s.memberId, "xiaohongshu")?.cookies();
    s.h.platforms.xiaohongshu.credentialStatus = "unknown";
    const refused = await put({ value: "amber_candidate=<placeholder>", confirm: true });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.code).toBe("conflict.login_not_confirmed");
    expect(s.h.repository.withTransaction((scope) => scope.platformAccounts.get(s.memberId, "xiaohongshu"))).toEqual(before);
    expect(await s.accounts.credentialFor(s.memberId, "xiaohongshu")?.cookies()).toBe(stored);
  });

  it("reads the host's browser for an administrator at the host only", async () => {
    const s = await serverStack({ hostBrowser: true });
    Object.assign(s.h.platforms.youtube, { importBrowserCookies: async () => ".youtube.com\tTRUE\t/\tTRUE\t0\tLOGIN_INFO\t<placeholder>\n" });
    const member = await send(s.app, "POST", "/api/platform-accounts/youtube/import-browser", s.member, { payload: {} });
    expect(member.statusCode).toBe(403);
    expect(member.json().error.code).toBe("forbidden");
    const admin = await send(s.app, "POST", "/api/platform-accounts/youtube/import-browser", s.admin, { payload: { browser: "chrome" } });
    expect(admin.statusCode).toBe(200);
    expect(admin.json()).toEqual({ platform: "youtube", credentialStatus: "configured", hasCredential: true, status: "unknown" });
    expect(admin.body).not.toContain("placeholder");
    expect(s.h.repository.withTransaction((scope) => scope.platformAccounts.get(s.memberId, "youtube"))).toBeUndefined();
  });
});
