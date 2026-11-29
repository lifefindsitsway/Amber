import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findBrowserExecutable } from "../../../../src/server/adapters/host-browser/executable.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "amber-host-exe-"));
  dirs.push(dir);
  return dir;
}

function file(path: string, content = "#!/bin/sh\nexit 0\n", mode = 0o755): string {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
  chmodSync(path, mode);
  return path;
}

describe("findBrowserExecutable", () => {
  it("prefers Chrome over Chromium and Edge regardless of PATH order", () => {
    const root = scratch();
    file(join(root, "a", "microsoft-edge"));
    file(join(root, "a", "chromium"));
    const chrome = file(join(root, "b", "google-chrome-stable"));
    expect(findBrowserExecutable(`${join(root, "a")}:${join(root, "b")}`)).toBe(chrome);
  });

  it("finds Chromium and Edge when Chrome is absent, and nothing on an empty PATH", () => {
    const root = scratch();
    const edge = file(join(root, "bin", "microsoft-edge-stable"));
    expect(findBrowserExecutable(join(root, "bin"))).toBe(edge);
    expect(findBrowserExecutable(undefined)).toBeUndefined();
    expect(findBrowserExecutable("")).toBeUndefined();
  });

  it("skips files that are not executable, directories and relative PATH entries", () => {
    const root = scratch();
    file(join(root, "a", "google-chrome-stable"), "#!/bin/sh\n", 0o644);
    mkdirSync(join(root, "a", "google-chrome"));
    const chromium = file(join(root, "b", "chromium"));
    expect(findBrowserExecutable(`relative/bin:${join(root, "a")}:${join(root, "b")}`)).toBe(chromium);
  });

  it("follows links to a real browser", () => {
    const root = scratch();
    const real = file(join(root, "opt", "chrome", "google-chrome"));
    mkdirSync(join(root, "bin"));
    symlinkSync(real, join(root, "bin", "google-chrome-stable"));
    expect(findBrowserExecutable(join(root, "bin"))).toBe(join(root, "bin", "google-chrome-stable"));
  });

  it("skips snap launchers: links onto the snap command and scripts that run a snap", () => {
    const root = scratch();
    const snap = file(join(root, "usr", "snap"));
    mkdirSync(join(root, "bin"));
    symlinkSync(snap, join(root, "bin", "chromium"));
    file(join(root, "bin", "chromium-browser"), "#!/bin/sh\nexec /snap/bin/chromium \"$@\"\n");
    file(join(root, "bin", "google-chrome"), "#!/bin/sh\nexec snap run chromium \"$@\"\n");
    const edge = file(join(root, "bin", "microsoft-edge"));
    expect(findBrowserExecutable(join(root, "bin"))).toBe(edge);
  });

  it("skips anything under /snap/", () => {
    // `/snap/bin` entries never resolve to a usable browser, existing or not.
    expect(findBrowserExecutable("/snap/bin")).toBeUndefined();
  });
});
