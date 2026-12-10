import { describe, expect, it } from "vitest";
import { admitUrl, parseContentRange, strongEtag } from "../../../../src/server/adapters/platform/media-request.ts";

describe("admitUrl", () => {
  const hosts = ["xhscdn.com"];

  it("admits https URLs on an allowed host or below it at a label boundary", () => {
    expect(admitUrl("https://xhscdn.com/a.mp4", hosts)?.hostname).toBe("xhscdn.com");
    expect(admitUrl("https://sns-video-bd.xhscdn.com/a.mp4?sign=x", hosts)?.hostname).toBe("sns-video-bd.xhscdn.com");
  });

  it("refuses other schemes, look-alike hosts, ports, user info and addresses", () => {
    for (const text of [
      "http://xhscdn.com/a.mp4",
      "https://evilxhscdn.com/a.mp4",
      "https://xhscdn.com:443/a.mp4",
      "https://xhscdn.com:/a.mp4",
      "https://user@xhscdn.com/a.mp4",
      "https://1.2.3.4/a.mp4",
      "https://[::1]/a.mp4",
      "not a url",
    ]) {
      expect(admitUrl(text, hosts), text).toBeUndefined();
    }
    expect(admitUrl("https://xhscdn.com/a.mp4", [""])).toBeUndefined();
  });
});

describe("parseContentRange", () => {
  it("reads a complete range with a known total", () => {
    expect(parseContentRange("bytes 0-0/100")).toEqual({ start: 0, end: 0, total: 100 });
    expect(parseContentRange(" bytes 10-99/100 ")).toEqual({ start: 10, end: 99, total: 100 });
  });

  it("refuses unknown totals, inverted or out-of-bounds ranges and other forms", () => {
    for (const value of [undefined, "", "bytes 0-9/*", "bytes */100", "bytes 9-0/100", "bytes 0-100/100", "items 0-1/2"]) {
      expect(parseContentRange(value), String(value)).toBeUndefined();
    }
  });
});

describe("strongEtag", () => {
  it("keeps strong tags and drops weak or malformed ones", () => {
    expect(strongEtag(' "abc" ')).toBe('"abc"');
    expect(strongEtag('W/"abc"')).toBeUndefined();
    expect(strongEtag("abc")).toBeUndefined();
    expect(strongEtag(undefined)).toBeUndefined();
  });
});
