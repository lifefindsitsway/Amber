import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { TRASH_RETENTION_MS } from "../../src/server/domain/content.ts";
import { compose, hostBrowserSwitch, listenAddress, parseHostBrowser, parsePublicOrigin, readConfig, type Composition } from "../../src/server/compose.ts";
import type { HostBrowser, HostBrowserSession } from "../../src/server/ports/host-browser.ts";
import { tempDataDir } from "../tools/sqlite.ts";
import { SERVER_PORT_DEFAULT } from "../../src/shared/defaults.ts";
import { composeServerStack } from "../fixtures/server/composed-stack.ts";

const SERVER_ENV = { AMBER_MODE: "server", AMBER_DATA_DIR: "/data", AMBER_BIN_DIR: "/opt/amber/bin", AMBER_PUBLIC_ORIGIN: "https://amber.example.com" };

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
    expect(readConfig(SERVER_ENV)).toMatchObject({ trustedProxyCidrs: [] });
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
