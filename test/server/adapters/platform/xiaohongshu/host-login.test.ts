import { describe, expect, it } from "vitest";
import { XiaohongshuHostLogin } from "../../../../../src/server/adapters/platform/xiaohongshu/host-login.ts";
import type { HostCookieMeta } from "../../../../../src/server/ports/host-browser.ts";

const cookie = (name: string, cipherDigest: string, host = ".xiaohongshu.com"): HostCookieMeta => ({ name, host, cipherDigest });

describe("XiaohongshuHostLogin", () => {
  const login = new XiaohongshuHostLogin();

  it("opens the desktop site's home feed, which offers its login dialog to a visitor", () => {
    expect(login.platform).toBe("xiaohongshu");
    expect(login.loginUrl).toBe("https://www.xiaohongshu.com/explore");
    // A visitor gets a web_session too.
    expect(login.hintProvesLogin).toBe(false);
  });

  it("looks logged in when a web_session appears or its ciphertext changes", () => {
    expect(login.looksLoggedIn([cookie("web_session", "new")], [])).toBe(true);
    expect(login.looksLoggedIn([cookie("web_session", "after")], [cookie("web_session", "before")])).toBe(true);
    expect(login.looksLoggedIn([cookie("a1", "v"), cookie("web_session", "after", "www.xiaohongshu.com")], [cookie("web_session", "before")])).toBe(true);
  });

  it("does not look logged in with the visitor's unchanged session, other cookies or another site's web_session", () => {
    expect(login.looksLoggedIn([], [])).toBe(false);
    expect(login.looksLoggedIn([cookie("web_session", "visitor"), cookie("a1", "changed")], [cookie("web_session", "visitor"), cookie("a1", "v")])).toBe(false);
    expect(login.looksLoggedIn([cookie("a1", "v"), cookie("webId", "w")], [])).toBe(false);
    expect(login.looksLoggedIn([cookie("web_session", "new", ".example.com")], [])).toBe(false);
  });
});
