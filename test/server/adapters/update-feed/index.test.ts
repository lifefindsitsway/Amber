import { describe, expect, it } from "vitest";
import type { OutboundTransport, PinnedAddress } from "../../../../src/server/adapters/outbound-http/direct.ts";
import { PolicyOutboundHttpClient } from "../../../../src/server/adapters/outbound-http/policy-client.ts";
import { HttpUpdateFeed } from "../../../../src/server/adapters/update-feed/index.ts";
import { amberError, isAmberError } from "../../../../src/server/domain/errors.ts";
import { OutboundHttpError, type OutboundRequest, type OutboundResponse } from "../../../../src/server/ports/outbound-http.ts";
import { UPDATE_MANIFEST_URL } from "../../../../src/shared/app-identity.ts";
import { UPDATE_CHECK_TIMEOUT_MS } from "../../../../src/shared/defaults.ts";
import { ScriptedHttp } from "../../../fixtures/platform/scripted-io.ts";

// Every answer comes from a scripted client or transport; nothing leaves the machine.

const MANIFEST = {
  version: "0.9.3",
  notes: "新增\n- 服务端备份",
  pub_date: "2026-12-10T08:00:00Z",
  platforms: { "windows-x86_64": { signature: "placeholder-signature", url: "https://github.com/example/releases/download/v0.9.3/Amber_0.9.3_x64-setup.exe" } },
};

async function failureOf(promise: Promise<unknown>): Promise<{ class: string; code: string }> {
  try {
    await promise;
  } catch (error) {
    if (isAmberError(error)) return { class: error.appError.class, code: error.appError.code };
    throw error;
  }
  throw new Error("expected a failure");
}

describe("HttpUpdateFeed", () => {
  it("reads version, date and notes from the manifest and nothing else", async () => {
    const http = new ScriptedHttp(() => ({ body: MANIFEST }));
    const release = await new HttpUpdateFeed({ http }).latest();
    expect(release).toEqual({ version: "0.9.3", pubDate: Date.parse("2026-12-10T08:00:00Z"), notes: "新增\n- 服务端备份" });
    expect(JSON.stringify(release)).not.toMatch(/signature|https?:/u);
    const [request] = http.requests;
    expect(request).toMatchObject({ url: UPDATE_MANIFEST_URL, method: "GET", publicOnly: true, timeoutMs: UPDATE_CHECK_TIMEOUT_MS });
    expect(request?.redirect).toBeUndefined();
    expect(request?.trustedHosts).toEqual(["github.com", "githubusercontent.com"]);
  });

  it("accepts a manifest without notes or date, and a leading v on the version", async () => {
    const http = new ScriptedHttp(() => ({ body: { version: "v1.0.0-rc.1", platforms: {} } }));
    expect(await new HttpUpdateFeed({ http }).latest()).toEqual({ version: "1.0.0-rc.1", notes: "" });
  });

  it.each([
    ["not JSON", "<html>captive portal</html>"],
    ["no version", { notes: "x" }],
    ["a version that is not semver", { version: "latest", notes: "x" }],
    ["notes of the wrong type", { version: "1.0.0", notes: ["x"] }],
    ["an unparsable date", { version: "1.0.0", pub_date: "yesterday" }],
    ["an array", [MANIFEST]],
  ])("refuses %s as unreachable", async (_name, body) => {
    const http = new ScriptedHttp(() => ({ body }));
    expect(await failureOf(new HttpUpdateFeed({ http }).latest())).toEqual({ class: "source_unreachable", code: "source_unreachable" });
  });

  it("refuses a manifest over the size cap, declared or streamed, without reading on", async () => {
    const huge = JSON.stringify({ ...MANIFEST, notes: "x".repeat(300 * 1024) });
    const declared = new ScriptedHttp(() => ({ body: huge, headers: { "content-length": String(huge.length) } }));
    expect((await failureOf(new HttpUpdateFeed({ http: declared }).latest())).class).toBe("source_unreachable");
    expect(declared.destroyed).toEqual([UPDATE_MANIFEST_URL]);
    const streamed = new ScriptedHttp(() => ({ body: huge }));
    expect((await failureOf(new HttpUpdateFeed({ http: streamed }).latest())).class).toBe("source_unreachable");
  });

  it("maps an error status and transport failures to unreachable", async () => {
    const status = new ScriptedHttp(() => ({ status: 404, body: "Not Found" }));
    expect((await failureOf(new HttpUpdateFeed({ http: status }).latest())).class).toBe("source_unreachable");
    expect(status.destroyed).toEqual([UPDATE_MANIFEST_URL]);
    const network = new ScriptedHttp(() => new OutboundHttpError("before_send", "network"));
    expect((await failureOf(new HttpUpdateFeed({ http: network }).latest())).class).toBe("source_unreachable");
  });

  it("gives up after its timeout", async () => {
    const http = new ScriptedHttp(
      (request) =>
        new Promise((resolve) => {
          request.signal.addEventListener("abort", () => resolve(new OutboundHttpError("before_send", "aborted")), { once: true });
        }),
    );
    expect((await failureOf(new HttpUpdateFeed({ http, timeoutMs: 20 }).latest())).class).toBe("source_unreachable");
  });

  it("passes refusals of the network policy and proxy failures through unchanged", async () => {
    const proxy = new ScriptedHttp(() => amberError("network_proxy_failed", "proxy down", { code: "network_proxy_failed.unreachable" }));
    expect(await failureOf(new HttpUpdateFeed({ http: proxy }).latest())).toEqual({ class: "network_proxy_failed", code: "network_proxy_failed.unreachable" });
  });

  it("follows the release redirect to the asset host under the strict policy, each hop public and pinned", async () => {
    const sent: Array<{ url: string; pinned: PinnedAddress | undefined }> = [];
    const assetUrl = "https://release-assets.githubusercontent.com/github-production-release-asset/1/latest.json?sig=placeholder";
    const transport: OutboundTransport = {
      async send(request: OutboundRequest, pinned?: PinnedAddress): Promise<OutboundResponse> {
        sent.push({ url: request.url, pinned });
        const redirect = request.url === UPDATE_MANIFEST_URL;
        const text = redirect ? "" : JSON.stringify(MANIFEST);
        return {
          status: redirect ? 302 : 200,
          headers: new Map(redirect ? [["location", assetUrl]] : [["content-type", "application/json"]]),
          body: (async function* () {
            yield new TextEncoder().encode(text);
          })(),
          text: async () => text,
        };
      },
    };
    const resolve = async (host: string) => [{ address: host === "github.com" ? "140.82.112.3" : "185.199.108.133", family: 4 }];
    const http = new PolicyOutboundHttpClient({ mode: "strict", resolve, transport });
    expect((await new HttpUpdateFeed({ http }).latest()).version).toBe("0.9.3");
    expect(sent).toEqual([
      { url: UPDATE_MANIFEST_URL, pinned: { address: "140.82.112.3", family: 4 } },
      { url: assetUrl, pinned: { address: "185.199.108.133", family: 4 } },
    ]);
  });

  it("refuses a feed host that resolves to a private address, even when allowlisted", async () => {
    const transport: OutboundTransport = { send: async () => Promise.reject(new Error("must not be sent")) };
    const resolve = async () => [{ address: "10.0.0.5", family: 4 }];
    const http = new PolicyOutboundHttpClient({ mode: "strict", resolve, transport, allowlist: () => new Set(["https://github.com"]) });
    expect((await failureOf(new HttpUpdateFeed({ http }).latest())).class).toBe("network_blocked_by_policy");
  });
});
