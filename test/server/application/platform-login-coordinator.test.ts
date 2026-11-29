import { afterEach, describe, expect, it } from "vitest";
import { BilibiliQrLogin } from "../../../src/server/adapters/platform/bilibili/qr-login.ts";
import { PlatformLoginCoordinator, type LoginTicket } from "../../../src/server/application/platform-login-coordinator.ts";
import { PlatformQrLoginService } from "../../../src/server/application/platform-qr-login.ts";
import { parseNetscapeCookies } from "../../../src/server/domain/platform-cookie.ts";
import type { RepositoryScope } from "../../../src/server/ports/repository.ts";
import { QR_POLL_INTERVAL_MS } from "../../../src/shared/defaults.ts";
import { GENERATE, POLL_CONFIRMED, POLL_PENDING } from "../../fixtures/platform/bilibili-qr.ts";
import { ScriptedHttp, signal } from "../../fixtures/platform/scripted-io.ts";
import { BOB, createHarness, gate, LOCAL, type Harness } from "../../fixtures/pipeline/harness.ts";

const open: Harness[] = [];
afterEach(async () => {
  for (const created of open.splice(0)) await created.close();
});

function harness(): Harness {
  const h = createHarness();
  open.push(h);
  return h;
}

const PASTED = "amber_pasted_cookie=<placeholder>";

/** A registered attempt that records whether it was cancelled. */
function attempt(coordinator: PlatformLoginCoordinator, owner: string, platform: "bilibili" | "youtube", session: { valid(): boolean } | null = null) {
  const record = { cancelled: 0, ticket: undefined as unknown as LoginTicket };
  record.ticket = coordinator.begin(owner, platform, {
    session,
    cancel: () => {
      record.cancelled += 1;
    },
  });
  return record;
}

/** Creates the account, as a confirmed login would. */
const write = (h: Harness) => (scope: RepositoryScope) =>
  scope.platformAccounts.insert({ id: h.newId(), userId: LOCAL.userId, platform: "bilibili", credentialRef: h.secrets.store(LOCAL.userId, "x"), status: "valid" });

const accountOf = (h: Harness, userId = LOCAL.userId) => h.repository.withTransaction((scope) => scope.platformAccounts.get(userId, "bilibili"));

describe("PlatformLoginCoordinator", () => {
  it("cancels the pair's earlier attempt when another begins, and only that pair's", () => {
    const h = harness();
    const coordinator = new PlatformLoginCoordinator({ repository: h.repository });
    const first = attempt(coordinator, LOCAL.userId, "bilibili");
    const otherPlatform = attempt(coordinator, LOCAL.userId, "youtube");
    const otherUser = attempt(coordinator, BOB.userId, "bilibili");
    const second = attempt(coordinator, LOCAL.userId, "bilibili");
    expect([first.cancelled, otherPlatform.cancelled, otherUser.cancelled, second.cancelled]).toEqual([1, 0, 0, 0]);
    expect(coordinator.isCurrent(first.ticket)).toBe(false);
    expect(coordinator.commit(first.ticket, write(h))).toEqual({ ok: false });
    expect(accountOf(h)).toBeUndefined();
    expect(coordinator.commit(second.ticket, write(h))).toEqual({ ok: true, value: undefined });
    expect(accountOf(h)).toMatchObject({ status: "valid" });
    // A ticket writes once: its own write moved the generation on.
    expect(coordinator.isCurrent(second.ticket)).toBe(false);
    expect(coordinator.commit(second.ticket, () => "again")).toEqual({ ok: false });
  });

  it("refuses a late result after a direct write, a removal, the user's suspension or a credentials reset", () => {
    const h = harness();
    const coordinator = new PlatformLoginCoordinator({ repository: h.repository });
    const cases: Array<[string, () => void]> = [
      ["direct write", () => coordinator.directWrite(LOCAL.userId, "bilibili", () => undefined)],
      ["removal", () => coordinator.cancelPlatform(LOCAL.userId, "bilibili")],
      ["owner", () => coordinator.cancelOwner(LOCAL.userId)],
      ["reset", () => coordinator.cancelAll()],
    ];
    for (const [name, interrupt] of cases) {
      const late = attempt(coordinator, LOCAL.userId, "bilibili");
      const bystander = attempt(coordinator, BOB.userId, "youtube");
      interrupt();
      expect(late.cancelled, name).toBe(1);
      expect(coordinator.commit(late.ticket, write(h)), name).toEqual({ ok: false });
      expect(bystander.cancelled, name).toBe(name === "reset" ? 1 : 0);
    }
    expect(accountOf(h)).toBeUndefined();
  });

  it("refuses a result once the user is suspended or deleted, or the session that started the attempt ended", () => {
    const h = harness();
    const coordinator = new PlatformLoginCoordinator({ repository: h.repository });
    const setStatus = (status: "active" | "suspended") =>
      h.repository.withTransaction((scope) => {
        const user = scope.users.get(LOCAL.userId);
        if (user !== undefined) scope.users.update({ ...user, status });
      });

    // Even without the administration telling it, the transaction sees the suspension.
    const suspended = attempt(coordinator, LOCAL.userId, "bilibili");
    setStatus("suspended");
    expect(coordinator.commit(suspended.ticket, write(h))).toEqual({ ok: false });
    setStatus("active");

    const missing = attempt(coordinator, "01NOSUCHUSER00000000000000", "bilibili");
    expect(coordinator.commit(missing.ticket, () => "written")).toEqual({ ok: false });

    let valid = true;
    const revoked = attempt(coordinator, LOCAL.userId, "bilibili", { valid: () => valid });
    valid = false;
    expect(coordinator.commit(revoked.ticket, write(h))).toEqual({ ok: false });
    expect(accountOf(h)).toBeUndefined();

    valid = true;
    const live = attempt(coordinator, LOCAL.userId, "bilibili", { valid: () => valid });
    expect(coordinator.commit(live.ticket, write(h)).ok).toBe(true);
  });

  it("changes nothing when a direct write throws", () => {
    const h = harness();
    const coordinator = new PlatformLoginCoordinator({ repository: h.repository });
    const pending = attempt(coordinator, LOCAL.userId, "bilibili");
    expect(() =>
      coordinator.directWrite(LOCAL.userId, "bilibili", () => {
        throw new Error("scripted");
      }),
    ).toThrow("scripted");
    expect(pending.cancelled).toBe(0);
    expect(coordinator.isCurrent(pending.ticket)).toBe(true);
  });

  it("writes a check's verdict only if nothing replaced or removed the login since it started", () => {
    const h = harness();
    const coordinator = new PlatformLoginCoordinator({ repository: h.repository });
    let writes = 0;
    const count = () => {
      writes += 1;
    };
    expect(coordinator.writeIfCurrent(coordinator.observe(LOCAL.userId, "bilibili"), count)).toBe(true);
    for (const interrupt of [
      () => coordinator.directWrite(LOCAL.userId, "bilibili", () => undefined),
      () => coordinator.cancelPlatform(LOCAL.userId, "bilibili"),
      () => coordinator.cancelAll(),
      () => attempt(coordinator, LOCAL.userId, "bilibili"),
    ]) {
      const mark = coordinator.observe(LOCAL.userId, "bilibili");
      interrupt();
      expect(coordinator.writeIfCurrent(mark, count)).toBe(false);
    }
    // Another platform moving on is no reason to drop the verdict.
    const mark = coordinator.observe(LOCAL.userId, "bilibili");
    coordinator.cancelPlatform(LOCAL.userId, "youtube");
    expect(coordinator.writeIfCurrent(mark, count)).toBe(true);
    expect(writes).toBe(2);
  });

  it("forgets a finished attempt: a later write does not cancel it again", () => {
    const h = harness();
    const coordinator = new PlatformLoginCoordinator({ repository: h.repository });
    const done = attempt(coordinator, LOCAL.userId, "bilibili");
    coordinator.finish(done.ticket);
    coordinator.cancelPlatform(LOCAL.userId, "bilibili");
    expect(done.cancelled).toBe(0);
  });

  it("closes by cancelling every attempt and awaiting their cleanup; nothing is written afterwards", async () => {
    const h = harness();
    const coordinator = new PlatformLoginCoordinator({ repository: h.repository });
    const release = gate();
    let cleaned = false;
    const slow = coordinator.begin(LOCAL.userId, "bilibili", {
      session: null,
      cancel: async () => {
        await release.promise;
        cleaned = true;
      },
    });
    const failing = coordinator.begin(BOB.userId, "bilibili", { session: null, cancel: async () => Promise.reject(new Error("scripted")) });
    const closing = coordinator.close();
    let closed = false;
    void closing.then(() => {
      closed = true;
    });
    await Promise.resolve();
    expect(closed).toBe(false);
    release.open();
    await expect(closing).resolves.toBeUndefined();
    expect(cleaned).toBe(true);
    expect(coordinator.commit(slow, () => "late")).toEqual({ ok: false });
    expect(coordinator.commit(failing, () => "late")).toEqual({ ok: false });

    const afterwards = attempt(coordinator, LOCAL.userId, "youtube");
    expect(afterwards.cancelled).toBe(1);
    expect(coordinator.commit(afterwards.ticket, () => "late")).toEqual({ ok: false });
  });
});

describe("login writes through the coordinator", () => {
  /** A QR attempt whose confirmation is held back until `release.open()`. */
  async function lateQrConfirmation(h: Harness, session: { valid(): boolean } | null = null) {
    const clock = { now: 1_800_000_000_000 };
    const release = gate();
    let polls = 0;
    const http = new ScriptedHttp(async (request) => {
      if (new URL(request.url).pathname.endsWith("/generate")) return GENERATE;
      polls += 1;
      if (polls > 1) return POLL_PENDING;
      await release.promise;
      return POLL_CONFIRMED;
    });
    const qr = new PlatformQrLoginService({ logins: [new BilibiliQrLogin({ http, now: () => clock.now })], accounts: h.platformAccounts, now: () => clock.now, newId: h.newId });
    const { attemptId } = await qr.start(LOCAL, "bilibili", signal(), session);
    clock.now += QR_POLL_INTERVAL_MS;
    const late = qr.status(LOCAL, "bilibili", attemptId, signal());
    return { qr, attemptId, release, late };
  }

  const storedNames = async (h: Harness) => parseNetscapeCookies((await h.platformAccounts.credentialFor(LOCAL.userId, "bilibili")?.cookies()) ?? "").map((cookie) => cookie.name);

  it("keeps pasted cookies that arrived while a QR confirmation was on its way; the QR attempt ends", async () => {
    const h = harness();
    const { release, late } = await lateQrConfirmation(h);
    h.platformAccounts.putCookies(LOCAL, "bilibili", PASTED);
    release.open();
    expect(await late).toEqual({ status: "expired" });
    expect(accountOf(h)).toMatchObject({ status: "unknown" });
    expect(await storedNames(h)).toEqual(["amber_pasted_cookie"]);
  });

  it("keeps the QR login once confirmed, and pasted cookies afterwards replace it", async () => {
    const h = harness();
    const { release, late } = await lateQrConfirmation(h);
    release.open();
    expect(await late).toEqual({ status: "confirmed" });
    expect(await storedNames(h)).toContain("SESSDATA");
    h.platformAccounts.putCookies(LOCAL, "bilibili", PASTED);
    expect(await storedNames(h)).toEqual(["amber_pasted_cookie"]);
  });

  it("stores nothing when the login was removed or every credential reset during the attempt", async () => {
    const h = harness();
    h.platformAccounts.putCookies(LOCAL, "bilibili", PASTED);
    const removed = await lateQrConfirmation(h);
    h.platformAccounts.delete(LOCAL, "bilibili");
    removed.release.open();
    expect(await removed.late).toEqual({ status: "expired" });
    expect(accountOf(h)).toBeUndefined();

    const reset = await lateQrConfirmation(h);
    // What resetting every credential does to platform logins.
    h.repository.withTransaction((scope) => scope.platformAccounts.deleteAll());
    h.platformAccounts.coordinator.cancelAll();
    reset.release.open();
    expect(await reset.late).toEqual({ status: "expired" });
    expect(accountOf(h)).toBeUndefined();
  });

  it("stores nothing once the session that started the attempt is revoked or its user suspended", async () => {
    const h = harness();
    let valid = true;
    const revoked = await lateQrConfirmation(h, { valid: () => valid });
    valid = false;
    revoked.release.open();
    expect(await revoked.late).toEqual({ status: "expired" });
    expect(accountOf(h)).toBeUndefined();

    const suspended = await lateQrConfirmation(h);
    h.platformAccounts.coordinator.cancelOwner(LOCAL.userId);
    suspended.release.open();
    expect(await suspended.late).toEqual({ status: "expired" });
    expect(accountOf(h)).toBeUndefined();
  });
});
