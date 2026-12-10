import { describe, expect, it } from "vitest";
import { compareReleaseVersions, parseReleaseVersion, type ReleaseVersion } from "../../../src/server/domain/release-version.ts";

function version(text: string): ReleaseVersion {
  const parsed = parseReleaseVersion(text);
  if (parsed === undefined) throw new Error(`not a version: ${text}`);
  return parsed;
}

describe("parseReleaseVersion", () => {
  it("reads core, pre-release and build, with an optional leading v", () => {
    expect(parseReleaseVersion("0.9.2")).toEqual({ major: 0, minor: 9, patch: 2, prerelease: [] });
    expect(parseReleaseVersion("v1.2.3-rc.1+build.5")).toEqual({ major: 1, minor: 2, patch: 3, prerelease: ["rc", "1"] });
  });

  it.each(["", "1.2", "1.2.3.4", "01.2.3", "1.2.3-", "1.2.3-01", "1.2.3-a..b", "1.2.3+", "latest", "r1.2.3", " 1.2.3", `1.2.3-${"a".repeat(80)}`, "99999999999999999999.0.0"])(
    "refuses %j",
    (text) => {
      expect(parseReleaseVersion(text)).toBeUndefined();
    },
  );
});

describe("compareReleaseVersions", () => {
  it("orders by semver precedence", () => {
    const ordered = ["0.9.2", "0.9.3-alpha", "0.9.3-alpha.1", "0.9.3-alpha.beta", "0.9.3-beta", "0.9.3-beta.2", "0.9.3-beta.11", "0.9.3-rc.1", "0.9.3", "0.10.0", "1.0.0"];
    for (let index = 1; index < ordered.length; index++) {
      const lower = version(ordered[index - 1] as string);
      const higher = version(ordered[index] as string);
      expect(compareReleaseVersions(lower, higher), `${ordered[index - 1]} < ${ordered[index]}`).toBeLessThan(0);
      expect(compareReleaseVersions(higher, lower), `${ordered[index]} > ${ordered[index - 1]}`).toBeGreaterThan(0);
    }
  });

  it("ignores build metadata and the leading v", () => {
    expect(compareReleaseVersions(version("1.0.0+a"), version("v1.0.0+b"))).toBe(0);
  });
});
