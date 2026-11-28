import { describe, expect, it } from "vitest";
import { PLATFORMS } from "../../../../src/shared/enums.ts";
import { common } from "../../../../src/shared/i18n/zh-CN/ui-common.ts";
import { shell } from "../../../../src/shared/i18n/zh-CN/ui-shell.ts";

describe("new page link box hint", () => {
  // The hint is the first place a user learns what can be pasted, so a platform added to the
  // enumeration without being named here would go unnoticed; this keeps the two together.
  it("names every supported platform by its source badge label", () => {
    for (const platform of PLATFORMS) {
      expect(shell.newPage.urlPlaceholder).toContain(common.source[platform]);
    }
  });

  it("names them in the enumeration order", () => {
    const positions = PLATFORMS.map((platform) => shell.newPage.urlPlaceholder.indexOf(common.source[platform]));
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });
});
