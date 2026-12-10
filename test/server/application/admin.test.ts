import { afterEach, describe, expect, it } from "vitest";
import { isAmberError } from "../../../src/server/domain/errors.ts";
import { createAdmin } from "../../fixtures/pipeline/admin.ts";
import { BOB, configureAsr, configureLlm, createHarness, LOCAL, type Harness, type HarnessOptions } from "../../fixtures/pipeline/harness.ts";
import { countRows } from "../../tools/sqlite.ts";

const open: Harness[] = [];
afterEach(async () => {
  for (const created of open.splice(0)) await created.close();
});

function harness(options: HarnessOptions = {}): Harness {
  const created = createHarness(options);
  open.push(created);
  return created;
}

async function failure(run: () => unknown): Promise<{ class: string; code: string }> {
  try {
    await run();
  } catch (error) {
    if (isAmberError(error)) return error.appError;
    throw error;
  }
  throw new Error("expected a rejection");
}

describe("AdminService access", () => {
  it("refuses every operation to a non-admin", async () => {
    const h = harness();
    const { admin } = createAdmin(h);
    const calls: Array<() => unknown> = [
      () => admin.getAllowlist(BOB),
      () => admin.putAllowlist(BOB, { origins: [] }),
      () => admin.resetCredentials(BOB),
    ];
    for (const call of calls) {
      expect((await failure(call)).class).toBe("forbidden");
    }
  });
});

describe("allowlist", () => {
  it("replaces the allowlist with normalized exact origins and rejects patterns", async () => {
    const h = harness();
    const { admin } = createAdmin(h);
    expect(admin.putAllowlist(LOCAL, { origins: ["HTTP://Relay.LAN:8080/", "http://relay.lan:8080", "https://10.0.0.5"] })).toEqual({
      origins: ["http://relay.lan:8080", "https://10.0.0.5"],
    });
    for (const entry of ["http://*.lan", "10.0.0.0/8", "https://relay.lan/v1", "^https://.*$"]) {
      expect((await failure(() => admin.putAllowlist(LOCAL, { origins: [entry] }))).code, entry).toBe("invalid_request.allowlist_entry");
    }
    expect(admin.getAllowlist(LOCAL)).toEqual({ origins: ["http://relay.lan:8080", "https://10.0.0.5"] });
    admin.putAllowlist(LOCAL, { origins: [] });
    expect(admin.getAllowlist(LOCAL).origins).toEqual([]);
  });
});

describe("resetting all credentials", () => {
  it("removes every secret and reference in one transaction, then rotates the key", async () => {
    const h = harness();
    let secretsAtRotation = -1;
    const { admin } = createAdmin(h, {
      rotation: {
        rotate: async () => {
          secretsAtRotation = countRows(h.db, "secret");
        },
      },
    });
    const modelRef = configureLlm(h, BOB.userId);
    configureAsr(h, LOCAL.userId);
    const cookieRef = h.secrets.store(BOB.userId, "<placeholder-cookie>");
    h.repository.withTransaction((scope) =>
      scope.platformAccounts.insert({ id: h.newId(), userId: BOB.userId, platform: "bilibili", credentialRef: cookieRef, status: "valid" }),
    );
    const searchRef = h.secrets.store(LOCAL.userId, "tvly-placeholder");
    h.repository.withTransaction((scope) => scope.webSearchProfiles.put({ userId: LOCAL.userId, service: "tavily", credentialRef: searchRef, createdAt: 1, updatedAt: 1 }));
    expect(countRows(h.db, "secret")).toBe(4);

    const { credentialsResetAt } = await admin.resetCredentials(LOCAL);
    expect(secretsAtRotation).toBe(0);
    expect(countRows(h.db, "secret")).toBe(0);
    expect(countRows(h.db, "platform_account")).toBe(0);
    expect(countRows(h.db, "provider_profile", "credential_ref IS NULL AND id = ?", modelRef.providerProfileId)).toBe(1);
    expect(countRows(h.db, "asr_provider_profile", "credential_ref IS NOT NULL")).toBe(0);
    expect(countRows(h.db, "web_search_profile", "credential_ref IS NULL")).toBe(1);
    expect(h.repository.withTransaction((scope) => scope.instanceSettings.get()?.credentialsResetAt)).toBe(credentialsResetAt);
    // Instance settings keep working with the audit field present.
    expect(h.settings.patch(LOCAL, { concurrencyPipeline: 3 }).concurrencyPipeline).toBe(3);
    expect(h.repository.withTransaction((scope) => scope.instanceSettings.get()?.credentialsResetAt)).toBe(credentialsResetAt);
  });
});

describe("platform logins in progress", () => {
  it("end for everyone when every credential is reset", async () => {
    const h = harness();
    const { admin } = createAdmin(h, { rotation: { rotate: async () => undefined }, platformLogins: h.platformAccounts.coordinator });
    const cancelled: string[] = [];
    const begin = (userId: string, platform: "bilibili" | "youtube") =>
      h.platformAccounts.coordinator.begin(userId, platform, { session: null, cancel: () => void cancelled.push(`${userId}/${platform}`) });
    const bobs = begin(BOB.userId, "bilibili");
    begin(LOCAL.userId, "youtube");
    await admin.resetCredentials(LOCAL);
    expect(cancelled.sort()).toEqual([`${BOB.userId}/bilibili`, `${LOCAL.userId}/youtube`]);
    expect(h.platformAccounts.saveAttemptLogin(bobs, ".bilibili.com\tTRUE\t/\tTRUE\t0\tSESSDATA\t<placeholder>", "valid")).toBe(false);
    expect(countRows(h.db, "platform_account")).toBe(0);
  });
});
