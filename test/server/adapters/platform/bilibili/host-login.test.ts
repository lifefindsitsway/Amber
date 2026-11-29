import { describe, expect, it } from "vitest";
import { BilibiliHostLogin } from "../../../../../src/server/adapters/platform/bilibili/host-login.ts";
import type { HostCookieMeta } from "../../../../../src/server/ports/host-browser.ts";

const NOW = 1_800_000_000_000;
const cookie = (name: string, host = ".bilibili.com", expiresAt?: number): HostCookieMeta => ({ name, host, cipherDigest: `${name}-digest`, ...(expiresAt === undefined ? {} : { expiresAt }) });

describe("BilibiliHostLogin", () => {
  const login = new BilibiliHostLogin({ now: () => NOW });

  it("opens bilibili's passport login page", () => {
    expect(login.platform).toBe("bilibili");
    expect(login.loginUrl).toBe("https://passport.bilibili.com/login");
    // Nobody but a logged-in user has SESSDATA and bili_jct.
    expect(login.hintProvesLogin).toBe(true);
  });

  it("looks logged in once SESSDATA and bili_jct are both on a bilibili host and unexpired", () => {
    expect(login.looksLoggedIn([cookie("SESSDATA"), cookie("bili_jct")], [])).toBe(true);
    expect(login.looksLoggedIn([cookie("SESSDATA", "passport.bilibili.com", NOW + 1000), cookie("bili_jct", "bilibili.com")], [])).toBe(true);
    // The baseline does not matter: a visitor never has them.
    expect(login.looksLoggedIn([cookie("SESSDATA"), cookie("bili_jct")], [cookie("SESSDATA"), cookie("bili_jct")])).toBe(true);
  });

  it("does not look logged in with a visitor's cookies, half a login, expired or foreign cookies", () => {
    expect(login.looksLoggedIn([], [])).toBe(false);
    expect(login.looksLoggedIn([cookie("buvid3"), cookie("b_nut")], [])).toBe(false);
    expect(login.looksLoggedIn([cookie("SESSDATA")], [])).toBe(false);
    expect(login.looksLoggedIn([cookie("bili_jct")], [])).toBe(false);
    expect(login.looksLoggedIn([cookie("SESSDATA", ".bilibili.com", NOW - 1), cookie("bili_jct")], [])).toBe(false);
    expect(login.looksLoggedIn([cookie("SESSDATA", ".notbilibili.com"), cookie("bili_jct", ".notbilibili.com")], [])).toBe(false);
    expect(login.looksLoggedIn([cookie("SESSDATA", ".example.com"), cookie("bili_jct")], [])).toBe(false);
  });
});
