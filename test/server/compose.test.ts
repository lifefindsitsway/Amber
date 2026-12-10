import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { TRASH_RETENTION_MS } from "../../src/server/domain/content.ts";
import { DataDirBusyError, DataDirLock, isDataDirLocked } from "../../src/server/adapters/sqlite/data-dir-lock.ts";
import { MASTER_KEY_FILE } from "../../src/server/adapters/secret-store/master-key.ts";
import { openDatabase } from "../../src/server/adapters/sqlite/database.ts";
import { ServerAccountRefused } from "../../src/server/application/auth.ts";
import { compose, hostBrowserSwitch, listenAddress, parseHostBrowser, parsePublicOrigin, readConfig, type Composition } from "../../src/server/compose.ts";
import type { HostBrowser, HostBrowserSession } from "../../src/server/ports/host-browser.ts";
import { tempDataDir } from "../tools/sqlite.ts";
import { SERVER_PORT_DEFAULT } from "../../src/shared/defaults.ts";
import { composeServerStack } from "../fixtures/server/composed-stack.ts";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DISPLACED_FILE, writeSwapRecord } from "../../src/server/pipeline/cache-swap.ts";
import { CACHE_SCRATCH_DIR } from "../../src/shared/app-identity.ts";

const SERVER_ENV = {
  AMBER_MODE: "server",
  AMBER_DATA_DIR: "/data",
  AMBER_BIN_DIR: "/opt/amber/bin",
  AMBER_PUBLIC_ORIGIN: "https://amber.example.com",
  AMBER_TRUSTED_PROXY_CIDRS: "127.0.0.1/32",
};

describe("readConfig", () => {
  it("reads the server-mode environment: mode, directories, log level, public origin and trusted proxies", () => {
    const config = readConfig({ ...SERVER_ENV, AMBER_TRUSTED_PROXY_CIDRS: " 172.18.0.0/16, ,10.0.0.0/8 " });
    expect(config).toMatchObject({
      mode: "server",
      dataDir: "/data",
      binDir: "/opt/amber/bin",
      logLevel: "info",
      publicOrigin: "https://amber.example.com",
      trustedProxyCidrs: ["172.18.0.0/16", "10.0.0.0/8"],
    });
    const { AMBER_TRUSTED_PROXY_CIDRS: _none, ...withoutProxies } = SERVER_ENV;
    expect(readConfig({ ...withoutProxies, AMBER_PUBLIC_ORIGIN: "http://localhost:4191" })).toMatchObject({ trustedProxyCidrs: [] });
  });

  it("runs the deployment check: the local instance starts, unsafe combinations stop start-up", () => {
    const { AMBER_TRUSTED_PROXY_CIDRS: _none, ...withoutProxies } = SERVER_ENV;
    expect(readConfig({ ...withoutProxies, AMBER_HOST: "127.0.0.1", AMBER_PUBLIC_ORIGIN: "http://localhost:4191" })).toMatchObject({ publicOrigin: "http://localhost:4191" });
    expect(() => readConfig(withoutProxies)).toThrow(/AMBER_TRUSTED_PROXY_CIDRS/u);
    expect(() => readConfig({ ...SERVER_ENV, AMBER_TRUSTED_PROXY_CIDRS: "0.0.0.0/0" })).toThrow(/AMBER_TRUSTED_PROXY_CIDRS/u);
    expect(() => readConfig({ ...SERVER_ENV, AMBER_HOST: "0.0.0.0" })).toThrow(/AMBER_LISTEN_PUBLIC=1/u);
    expect(readConfig({ ...SERVER_ENV, AMBER_HOST: "0.0.0.0", AMBER_LISTEN_PUBLIC: "1" })).toMatchObject({ mode: "server" });
    expect(() => readConfig({ ...SERVER_ENV, AMBER_HOST: "0.0.0.0", AMBER_LISTEN_PUBLIC: "yes" })).toThrow(/AMBER_LISTEN_PUBLIC/u);
    expect(() => readConfig({ ...SERVER_ENV, AMBER_HOST: "0.0.0.0", AMBER_LISTEN_PUBLIC: "1", AMBER_PUBLIC_ORIGIN: "http://127.0.0.1:4191" })).toThrow(/loopback host/u);
    expect(() => readConfig({ ...SERVER_ENV, AMBER_PUBLIC_ORIGIN: "http://amber.example.com" })).toThrow(/AMBER_PUBLIC_ORIGIN/u);
  });

  it("reads AMBER_HOST_BROWSER strictly: unset, empty or 0 is off, 1 is on, anything else stops start-up", () => {
    expect(readConfig(SERVER_ENV).hostBrowser).toBe(false);
    expect(readConfig({ ...SERVER_ENV, AMBER_HOST_BROWSER: "1" }).hostBrowser).toBe(true);
    for (const value of [undefined, "", "0"]) expect(parseHostBrowser(value), String(value)).toBe(false);
    for (const value of ["yes", "true", "2", " 1"]) {
      expect(() => readConfig({ ...SERVER_ENV, AMBER_HOST_BROWSER: value }), value).toThrow(/AMBER_HOST_BROWSER/);
    }
  });

  it("refuses an unknown mode and a server without a public origin", () => {
    expect(() => readConfig({ ...SERVER_ENV, AMBER_MODE: "cloud" })).toThrow(/AMBER_MODE/);
    const { AMBER_PUBLIC_ORIGIN: _omitted, ...withoutOrigin } = SERVER_ENV;
    expect(() => readConfig(withoutOrigin)).toThrow(/AMBER_PUBLIC_ORIGIN/);
  });
});

describe("parsePublicOrigin", () => {
  it("accepts https origins and http only on a loopback host", () => {
    expect(parsePublicOrigin("https://amber.example.com")).toBe("https://amber.example.com");
    expect(parsePublicOrigin("https://amber.example.com:8443/")).toBe("https://amber.example.com:8443");
    expect(parsePublicOrigin("http://127.0.0.1:4175")).toBe("http://127.0.0.1:4175");
    expect(parsePublicOrigin("http://localhost:3000")).toBe("http://localhost:3000");
  });

  it("rejects plain http elsewhere, paths, credentials and non-origins", () => {
    for (const value of ["http://amber.example.com", "https://amber.example.com/app", "https://u:p@amber.example.com", "amber.example.com", "https://amber.example.com?x=1", "HTTPS://Amber.example.com", ""]) {
      expect(() => parsePublicOrigin(value), value).toThrow(/AMBER_PUBLIC_ORIGIN/);
    }
  });
});

describe("listenAddress", () => {
  it("defaults to all interfaces on SERVER_PORT_DEFAULT and validates the port", () => {
    expect(listenAddress({})).toEqual({ host: "127.0.0.1", port: SERVER_PORT_DEFAULT });
    expect(listenAddress({ AMBER_HOST: "" })).toEqual({ host: "127.0.0.1", port: SERVER_PORT_DEFAULT });
    expect(listenAddress({ AMBER_HOST: "0.0.0.0" })).toEqual({ host: "0.0.0.0", port: SERVER_PORT_DEFAULT });
    expect(listenAddress({ AMBER_HOST: "127.0.0.1", AMBER_PORT: "4175" })).toEqual({ host: "127.0.0.1", port: 4175 });
    expect(() => listenAddress({ AMBER_PORT: "http" })).toThrow(/AMBER_PORT/);
  });
});

describe("compose lifecycle", () => {
  it("lets a stop that arrives during the startup sweep finish cleanly", async () => {
    const stack = await composeServerStack();
    const background = stack.composition.startBackground();
    await stack.close();
    await expect(background).resolves.toBeUndefined();
  });

  it("purges expired trash at start-up and removes its files, keeping what is still restorable", async () => {
    const stack = await composeServerStack();
    try {
      const { id: userId } = await stack.createUser("alice");
      const now = Date.now();
      const seed = (contentId: string, trashedAt: number) => {
        const assetId = `${contentId}A`;
        const storageRef = `assets/${userId}/${contentId}/${assetId}`;
        mkdirSync(join(stack.dataDir, "assets", userId, contentId), { recursive: true });
        writeFileSync(join(stack.dataDir, storageRef), "media");
        stack.composition.repository.withTransaction((scope) => {
          scope.contents.insert({ id: contentId, userId, source: { kind: "local" }, processingStatus: "succeeded", createdAt: 1, updatedAt: 1 });
          scope.mediaAssets.insert({
            id: assetId, userId, contentId, kind: "managed_upload", storageRef, mimeType: "video/mp4", sizeBytes: 5, availability: "available", retentionPolicy: "keep", createdAt: 1,
          });
          scope.contents.trash(userId, contentId, trashedAt);
        });
        return join(stack.dataDir, storageRef);
      };
      const expiredFile = seed("01EXPIREDCONTENT0000000000", now - TRASH_RETENTION_MS - 1);
      const keptFile = seed("01KEPTCONTENT0000000000000", now - 1000);
      await stack.composition.startBackground();
      await vi.waitFor(() => expect(existsSync(expiredFile)).toBe(false));
      expect(existsSync(join(stack.dataDir, "assets", userId, "01EXPIREDCONTENT0000000000"))).toBe(false);
      expect(existsSync(keptFile)).toBe(true);
      expect(stack.composition.repository.withTransaction((scope) => scope.contents.listTrashedIds(userId))).toEqual(["01KEPTCONTENT0000000000000"]);
    } finally {
      // Waits for the trash timer and the file worker before the database closes.
      await stack.close();
    }
  });
});

describe("the video cache in server mode", () => {
  it("serves the cache and burn routes, playback and download, keeps the cache in <data dir>/media, and leaves out the shell-only routes", async () => {
    const stack = await composeServerStack();
    try {
      const routes = stack.composition.routes.map((route) => `${route.method} ${route.url}`);
      expect(routes).toEqual(
        expect.arrayContaining([
          "GET /api/contents/:id/cache-media/qualities",
          "POST /api/contents/:id/cache-media/inspect",
          "POST /api/contents/:id/cache-media",
          "GET /api/media/cache-location",
          "PUT /api/media/cache-location",
          "POST /api/media/cache-location/holds/:assetId/keep",
          "POST /api/media/cache-location/holds/:assetId/restore",
          "GET /api/media/:assetId/download",
          "POST /api/contents/:id/burn",
          "GET /api/media/burn-outputs",
        ]),
      );
      for (const absent of ["PUT /api/media/:assetId/relink", "POST /api/media/:assetId/save-grant"]) {
        expect(routes).not.toContain(absent);
      }
      const location = await stack.send({ method: "GET", url: "/api/media/cache-location" }, stack.adminCookie);
      expect(location.statusCode).toBe(200);
      expect(location.json()).toMatchObject({ path: join(stack.dataDir, "media"), isDefault: true, available: true, fileCount: 0, holds: [] });
    } finally {
      await stack.close();
    }
  });

  it("finishes a replacement a crash interrupted after its commit, then offers the new cache as a download", async () => {
    const stack = await composeServerStack();
    try {
      const OLD = Buffer.from("old cache bytes");
      const NEW = Buffer.from("new cache bytes, replaced");
      const sha = (bytes: Buffer) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
      const userId = stack.composition.repository.withTransaction((scope) => scope.users.list()[0]?.id) as string;
      const contentId = "01CACHECONTENT000000000000";
      const oldId = "01OLDCACHE0000000000000000";
      const newId = "01NEWCACHE0000000000000000";
      const target = "media/课 [720P].mp4";
      const cacheRow = (id: string, bytes: Buffer, availability: "available" | "evicted") => ({
        id, userId, contentId, kind: "platform_cache" as const, storageRef: target, mimeType: "video/mp4", sizeBytes: bytes.length, quality: "720", qualityVerified: true,
        fingerprint: sha(bytes), availability, retentionPolicy: "evictable" as const, createdAt: 1,
      });
      stack.composition.repository.withTransaction((scope) => {
        scope.contents.insert({
          id: contentId, userId, title: "课", processingStatus: "succeeded", createdAt: 1, updatedAt: 1,
          source: { kind: "youtube", sourceUrl: "https://www.youtube.com/watch?v=abcdefghijk", platformContentId: "abcdefghijk" },
        });
        scope.mediaAssets.insert(cacheRow(oldId, OLD, "evicted"));
        scope.mediaAssets.insert(cacheRow(newId, NEW, "available"));
      });
      const cacheDir = join(stack.dataDir, "media");
      const scratch = join(cacheDir, CACHE_SCRATCH_DIR, newId);
      mkdirSync(scratch, { recursive: true });
      writeFileSync(join(cacheDir, "课 [720P].mp4"), NEW);
      writeFileSync(join(scratch, DISPLACED_FILE), OLD);
      await writeSwapRecord(scratch, {
        v: 1, targetRef: target, newAssetId: newId, newSizeBytes: NEW.length, newDigest: sha(NEW),
        displaced: { assetId: oldId, sizeBytes: OLD.length, digest: sha(OLD) },
      });
      await stack.composition.startBackground();
      expect(existsSync(scratch)).toBe(false);
      expect(readFileSync(join(cacheDir, "课 [720P].mp4"))).toEqual(NEW);
      const download = await stack.send({ method: "GET", url: `/api/media/${newId}/download` }, stack.adminCookie);
      expect(download.statusCode).toBe(200);
      expect(download.rawPayload).toEqual(NEW);
      expect((await stack.send({ method: "GET", url: `/api/media/${oldId}/download` }, stack.adminCookie)).statusCode).toBe(404);
    } finally {
      await stack.close();
    }
  });

  it("moves the cache to a server folder the admin names, and starts again on it", async () => {
    const stack = await composeServerStack();
    const folder = tempDataDir("amber-stack-cache-");
    try {
      const moved = await stack.send({ method: "PUT", url: "/api/media/cache-location", payload: { folder } }, stack.adminCookie);
      expect(moved.statusCode).toBe(202);
      let location = moved.json() as { path: string; isDefault: boolean; migration?: unknown };
      for (let tries = 0; location.migration !== undefined && tries < 50; tries++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        location = (await stack.send({ method: "GET", url: "/api/media/cache-location" }, stack.adminCookie)).json();
      }
      expect(location).toMatchObject({ path: join(realpathSync(folder), "media"), isDefault: false });
      expect(location.migration).toBeUndefined();
      // A folder inside the data directory is refused before anything is created there.
      const inside = await stack.send({ method: "PUT", url: "/api/media/cache-location", payload: { folder: join(stack.dataDir, "backups") } }, stack.adminCookie);
      expect(inside.statusCode).toBe(400);
      expect(inside.json().error.details).toEqual({ reason: "overlaps_data_dir" });
      expect(existsSync(join(stack.dataDir, "backups", "media"))).toBe(false);
      // The desktop client's shell-signed form means nothing here.
      const signed = await stack.send({ method: "PUT", url: "/api/media/cache-location", payload: { path: "/x/media", grant: "g" } }, stack.adminCookie);
      expect(signed.statusCode).toBe(400);
    } finally {
      await stack.close();
    }
    // A database naming a custom cache directory starts like any other.
    const again = await compose({
      mode: "server",
      dataDir: stack.dataDir,
      binDir: stack.dataDir,
      logLevel: "error",
      logDestination: { write: () => undefined },
      env: {},
      publicOrigin: "https://amber.example",
      trustedProxyCidrs: [],
      hostBrowser: false,
    });
    await again.shutdown();
  });
});

describe("hostBrowserSwitch", () => {
  const LOOPBACK_ORIGIN = "http://127.0.0.1:4191";

  it("is in effect only when asked for, in server mode, listening on loopback with a loopback public origin", () => {
    for (const host of [undefined, "127.0.0.1", "127.0.0.2", "::1", "[::1]", "localhost", "LOCALHOST"]) {
      const env = host === undefined ? {} : { AMBER_HOST: host };
      expect(hostBrowserSwitch({ mode: "server", env, hostBrowser: true, publicOrigin: LOOPBACK_ORIGIN }), String(host)).toEqual({ requested: true, effective: true });
    }
    for (const publicOrigin of ["http://localhost:4191", "http://127.0.0.1", "https://localhost", "http://[::1]:4191", "http://127.8.9.10:80"]) {
      expect(hostBrowserSwitch({ mode: "server", env: {}, hostBrowser: true, publicOrigin }), publicOrigin).toEqual({ requested: true, effective: true });
    }
    for (const host of ["0.0.0.0", "::", "192.168.1.5", "amber.example.com"]) {
      expect(hostBrowserSwitch({ mode: "server", env: { AMBER_HOST: host }, hostBrowser: true, publicOrigin: LOOPBACK_ORIGIN }), host).toEqual({
        requested: true,
        effective: false,
        ignoredBecause: "listen_not_loopback",
      });
    }
    // A reverse proxy on the same machine forwards remote visitors from loopback: its public origin gives it away.
    for (const publicOrigin of ["https://amber.example.com", "https://192.168.1.5:4191", "https://localhost.example.com", "https://127.0.0.1.example.com", undefined]) {
      expect(hostBrowserSwitch({ mode: "server", env: {}, hostBrowser: true, ...(publicOrigin === undefined ? {} : { publicOrigin }) }), String(publicOrigin)).toEqual({
        requested: true,
        effective: false,
        ignoredBecause: "public_origin_not_loopback",
      });
    }
    expect(hostBrowserSwitch({ mode: "local", env: {}, hostBrowser: true })).toEqual({ requested: true, effective: false, ignoredBecause: "local_mode" });
    expect(hostBrowserSwitch({ mode: "server", env: {}, hostBrowser: false })).toEqual({ requested: false, effective: false });
    expect(hostBrowserSwitch({ mode: "server", env: {} })).toEqual({ requested: false, effective: false });
  });
});

describe("compose with the host-browser switch", () => {
  const ORIGIN = "http://127.0.0.1:4191";
  const ADMIN = { AMBER_ADMIN_USERNAME: "root-admin", AMBER_ADMIN_PASSWORD: "initial-placeholder-pw" };

  /** A host browser whose windows record whether the database was still open when they were closed. */
  function recordingBrowser(repositoryOf: () => Composition["repository"] | undefined) {
    const events: string[] = [];
    const browser: HostBrowser = {
      availability: () => ({ ok: true }),
      sweep: async () => void events.push("sweep"),
      open: async (attemptId): Promise<HostBrowserSession> => {
        events.push(`open ${attemptId}`);
        let gone = false;
        return {
          cookieSnapshot: async () => [],
          exportCookies: async () => Promise.reject(new Error("not in this test")),
          exited: new Promise<void>(() => undefined),
          hasExited: () => gone,
          close: async () => {
            gone = true;
            let databaseOpen = true;
            try {
              repositoryOf()?.withTransaction((scope) => scope.users.list());
            } catch {
              databaseOpen = false;
            }
            events.push(`close ${attemptId} database ${databaseOpen ? "open" : "closed"}`);
          },
        };
      },
    };
    return { browser, events };
  }

  async function composed(env: Record<string, string>, publicOrigin = ORIGIN) {
    let composition: Composition | undefined;
    const { browser, events } = recordingBrowser(() => composition?.repository);
    let built = 0;
    composition = await compose({
      mode: "server",
      dataDir: tempDataDir("amber-host-browser-"),
      binDir: "/opt/amber/bin",
      logLevel: "error",
      logDestination: { write: () => undefined },
      env: { ...ADMIN, ...env },
      publicOrigin,
      trustedProxyCidrs: [],
      webRoot: tempDataDir("amber-host-browser-web-"),
      hostBrowser: true,
      createHostBrowser: () => {
        built += 1;
        return browser;
      },
    });
    return { composition, events, built: () => built };
  }

  /** Logs the bootstrap administrator in, completing the forced password change; returns the request headers. */
  async function adminHeaders(composition: Composition): Promise<Record<string, string>> {
    const headers = { "x-amber-request": "1", origin: ORIGIN, "content-type": "application/json" };
    const cookieOf = (response: { headers: Record<string, unknown> }) => {
      const header = [response.headers["set-cookie"]].flat()[0];
      return header === undefined ? undefined : (String(header).split(";")[0] as string);
    };
    const login = await composition.app.inject({ method: "POST", url: "/api/auth/login", headers, payload: JSON.stringify({ username: ADMIN.AMBER_ADMIN_USERNAME, password: ADMIN.AMBER_ADMIN_PASSWORD }) });
    const cookie = cookieOf(login) ?? "";
    const changed = await composition.app.inject({
      method: "POST",
      url: "/api/auth/change-password",
      headers: { ...headers, cookie },
      payload: JSON.stringify({ currentPassword: ADMIN.AMBER_ADMIN_PASSWORD, newPassword: "changed-placeholder-pw" }),
    });
    return { "x-amber-request": "1", origin: ORIGIN, cookie: cookieOf(changed) ?? cookie };
  }

  it("sweeps left-over profiles at start and ends every login window before the database closes", async () => {
    const { composition, events } = await composed({});
    await composition.startBackground();
    expect(events).toEqual(["sweep"]);
    const headers = await adminHeaders(composition);
    const started = await composition.app.inject({ method: "POST", url: "/api/platform-accounts/bilibili/host-login", headers: { ...headers, host: "localhost:4191" } });
    expect(started.statusCode).toBe(200);
    const { attemptId } = started.json() as { attemptId: string };
    await expect(composition.shutdown()).resolves.toBeUndefined();
    expect(events).toEqual(["sweep", `open ${attemptId}`, `close ${attemptId} database open`]);
  });

  it.each([
    ["listening beyond loopback", { AMBER_HOST: "0.0.0.0" }, ORIGIN, "listen_not_loopback"],
    ["behind a public origin", {}, "https://amber.example.com", "public_origin_not_loopback"],
  ] as const)("ignores the switch on a server %s: no host browser, no host-login route", async (_name, env, publicOrigin, reason) => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const { composition, built } = await composed(env, publicOrigin);
      try {
        expect(built()).toBe(0);
        expect(composition.routes.some((route) => route.url.includes("host-login") || route.url.includes("import-browser"))).toBe(false);
        expect(stderr.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("host_browser_ignored"))).toEqual([
          expect.stringContaining(`"reason":"${reason}"`),
        ]);
      } finally {
        await composition.shutdown();
      }
    } finally {
      stderr.mockRestore();
    }
  });
});

describe("compose security headers by deployment", () => {
  it("sends HSTS for a public origin and not for a loopback one", async () => {
    const stack = await composeServerStack();
    try {
      const response = await stack.composition.app.inject({ method: "GET", url: "/api/version" });
      expect(response.headers["strict-transport-security"]).toBe("max-age=31536000");
      expect(response.headers["x-frame-options"]).toBe("DENY");
    } finally {
      await stack.close();
    }
    const loopback = await compose({
      mode: "server",
      dataDir: tempDataDir("amber-loopback-"),
      binDir: "/opt/amber/bin",
      logLevel: "error",
      logDestination: { write: () => undefined },
      env: {},
      publicOrigin: "http://127.0.0.1:4191",
      trustedProxyCidrs: [],
      webRoot: tempDataDir("amber-loopback-web-"),
    });
    try {
      const response = await loopback.app.inject({ method: "GET", url: "/api/version" });
      expect(response.statusCode).toBe(200);
      expect(response.headers["strict-transport-security"]).toBeUndefined();
      expect(response.headers["x-frame-options"]).toBe("DENY");
    } finally {
      await loopback.shutdown();
    }
  });
});

describe("server-mode start-up: the single account and the data directory lock", () => {
  const ORIGIN = "https://amber.example";

  function serverConfig(dataDir: string, env: Record<string, string> = {}): Parameters<typeof compose>[0] {
    return {
      mode: "server",
      dataDir,
      binDir: dataDir,
      logLevel: "error",
      logDestination: { write: () => undefined },
      env: { ...env },
      publicOrigin: ORIGIN,
      trustedProxyCidrs: [],
      webRoot: tempDataDir("amber-account-web-"),
    };
  }

  /** A data directory whose migrated database holds exactly the given accounts. */
  function withAccounts(accounts: Array<{ id: string; role?: string; status?: string; login?: boolean }>): string {
    const dir = tempDataDir("amber-account-");
    const { db } = openDatabase(join(dir, "amber.db"), { backupDir: join(dir, "backups") });
    for (const account of accounts) {
      db.prepare("INSERT INTO user (id, role, status, created_at) VALUES (?, ?, ?, 1)").run(account.id, account.role ?? "admin", account.status ?? "active");
      if (account.login !== false) {
        db.prepare("INSERT INTO user_credential (user_id, username, password_hash, must_change_password) VALUES (?, ?, '<placeholder-hash>', 0)").run(account.id, `name-${account.id}`);
      }
    }
    db.close();
    return dir;
  }

  /** What a start-up would write first: built-in templates, instance settings, the master key file. */
  function written(dir: string) {
    const { db } = openDatabase(join(dir, "amber.db"), { backupDir: join(dir, "backups") });
    try {
      const count = (table: string) => (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
      return { templates: count("summary_template"), settings: count("instance_settings"), sessions: count("session"), masterKey: existsSync(join(dir, "secrets", MASTER_KEY_FILE)) };
    } finally {
      db.close();
    }
  }

  async function refusal(dir: string): Promise<string> {
    const error = await compose(serverConfig(dir)).then(
      async (composition) => {
        await composition.shutdown();
        throw new Error("expected start-up to be refused");
      },
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ServerAccountRefused);
    return String((error as Error).message);
  }

  it("without an account, opens the first-run setup", async () => {
    const composition = await compose(serverConfig(tempDataDir("amber-account-")));
    try {
      expect(composition.setupToken?.value).toEqual(expect.any(String));
    } finally {
      await composition.shutdown();
    }
  });

  it("starts with one active administrator that can log in, and ignores a preset then", async () => {
    const dir = withAccounts([{ id: "acct-1" }]);
    const composition = await compose(serverConfig(dir, { AMBER_ADMIN_USERNAME: "other-admin", AMBER_ADMIN_PASSWORD: "initial-placeholder-pw" }));
    try {
      expect(composition.setupToken).toBeUndefined();
      expect(composition.repository.withTransaction((scope) => scope.users.list()).map((user) => user.id)).toEqual(["acct-1"]);
    } finally {
      await composition.shutdown();
    }
  });

  it.each([
    ["has no login credential", { id: "acct-1", login: false }],
    ["is suspended", { id: "acct-1", status: "suspended" }],
    ["is not an administrator", { id: "acct-1", role: "user" }],
  ] as const)("refuses one account that %s, points to reset-password and writes nothing", async (problem, account) => {
    const dir = withAccounts([account]);
    const message = await refusal(dir);
    expect(message).toContain(problem);
    expect(message).toContain("reset-password");
    expect(written(dir)).toEqual({ templates: 0, settings: 0, sessions: 0, masterKey: false });
    // The refusal released the data directory.
    DataDirLock.acquire(dir).release();
  });

  it("refuses more than one account, naming each by id only, and changes nothing", async () => {
    const dir = withAccounts([{ id: "acct-1" }, { id: "acct-2", role: "user" }]);
    const message = await refusal(dir);
    expect(message).toContain("acct-1");
    expect(message).toContain("acct-2");
    expect(message).not.toContain("name-acct");
    expect(written(dir)).toEqual({ templates: 0, settings: 0, sessions: 0, masterKey: false });
    const { db } = openDatabase(join(dir, "amber.db"), { backupDir: join(dir, "backups") });
    try {
      expect(db.prepare("SELECT id, role, status FROM user ORDER BY id").all()).toEqual([
        { id: "acct-1", role: "admin", status: "active" },
        { id: "acct-2", role: "user", status: "active" },
      ]);
    } finally {
      db.close();
    }
  });

  it("holds the data directory while it runs: a second server on it is refused until the first shuts down", async () => {
    const dir = withAccounts([{ id: "acct-1" }]);
    const first = await compose(serverConfig(dir));
    await expect(compose(serverConfig(dir))).rejects.toBeInstanceOf(DataDirBusyError);
    expect(isDataDirLocked(dir)).toBe(true);
    await first.shutdown();
    expect(isDataDirLocked(dir)).toBe(false);
    const second = await compose(serverConfig(dir));
    await second.shutdown();
  });
});
