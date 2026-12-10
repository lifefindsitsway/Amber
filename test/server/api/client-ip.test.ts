import { describe, expect, it } from "vitest";
import { ClientIpResolver, isLoopbackAddress, isSameMachineRequest, parseTrustedProxyCidr, parseTrustedProxyCidrs } from "../../../src/server/api/client-ip.ts";

describe("ClientIpResolver", () => {
  it("uses the socket peer unless it is a trusted proxy, then the rightmost forwarded hop", () => {
    const resolver = new ClientIpResolver(["172.18.0.0/16", "fd00::/8"]);
    expect(resolver.resolve("203.0.113.5", "192.0.2.1")).toBe("203.0.113.5");
    expect(resolver.resolve("172.18.0.3", "1.1.1.1, 192.0.2.1")).toBe("192.0.2.1");
    expect(resolver.resolve("::ffff:172.18.0.3", ["1.1.1.1", "192.0.2.9"])).toBe("192.0.2.9");
    expect(resolver.resolve("fd00::1", "2001:db8::7")).toBe("2001:db8::7");
    // A trusted proxy that sent no usable hop falls back to itself.
    expect(resolver.resolve("172.18.0.3", undefined)).toBe("172.18.0.3");
    expect(resolver.resolve("172.18.0.3", "garbage")).toBe("172.18.0.3");
  });

  it("trusts nobody by default and refuses malformed CIDRs", () => {
    expect(new ClientIpResolver().resolve("10.0.0.1", "192.0.2.1")).toBe("10.0.0.1");
    for (const cidr of ["10.0.0.0", "10.0.0.0/33", "nonsense/8", "::/129"]) {
      expect(() => new ClientIpResolver([cidr]), cidr).toThrow(/CIDR/);
    }
    expect(parseTrustedProxyCidrs(" 10.0.0.0/8, ,172.16.0.0/12 ")).toEqual(["10.0.0.0/8", "172.16.0.0/12"]);
  });

  it("trusts proxies only on loopback and private networks", () => {
    for (const cidr of ["127.0.0.1/32", "127.0.0.0/8", "10.0.0.0/8", "10.20.0.0/16", "172.16.0.0/12", "172.31.1.0/24", "192.168.0.0/16", "192.168.1.10/32", "::1/128", "fc00::/7", "fd12:3456::/48"]) {
      expect(parseTrustedProxyCidr(cidr), cidr).toMatchObject({ bits: Number(cidr.split("/")[1]) });
      expect(() => new ClientIpResolver([cidr]), cidr).not.toThrow();
    }
    for (const cidr of ["0.0.0.0/0", "::/0", "0.0.0.0/1", "8.8.8.0/24", "1.1.1.1/32", "10.0.0.0/7", "172.16.0.0/11", "172.32.0.0/16", "192.168.0.0/15", "100.64.0.0/10", "169.254.0.0/16", "::/127", "fc00::/6", "fe80::/10", "2001:db8::/32", "::ffff:10.0.0.0/104"]) {
      expect(() => parseTrustedProxyCidr(cidr), cidr).toThrow(/loopback or private/u);
      expect(() => new ClientIpResolver([cidr]), cidr).toThrow(/CIDR/u);
    }
    for (const cidr of ["10.0.0.0/", "10.0.0.0/8/8", "10.0.0.0/x"]) {
      expect(() => parseTrustedProxyCidr(cidr), cidr).toThrow(/invalid trusted proxy CIDR/u);
    }
    expect(parseTrustedProxyCidrs(undefined)).toEqual([]);
  });
});

describe("isSameMachineRequest", () => {
  const sameMachine = (peer: string | undefined, headers: Record<string, string | string[] | undefined>) => isSameMachineRequest({ peer, headers });

  it("accepts a loopback peer naming a loopback host, over IPv4, IPv6 or a mapped address", () => {
    for (const peer of ["127.0.0.1", "127.8.9.10", "::1", "0:0:0:0:0:0:0:1", "::ffff:127.0.0.1"]) {
      expect(sameMachine(peer, { host: "localhost:4191" }), peer).toBe(true);
    }
    for (const host of ["localhost", "LOCALHOST:4191", "127.0.0.1:4191", "127.0.0.1", "127.1.2.3:80", "[::1]:4191", "[::1]"]) {
      expect(sameMachine("127.0.0.1", { host }), host).toBe(true);
    }
  });

  it("refuses a peer on another machine", () => {
    for (const peer of ["192.168.1.20", "10.0.0.2", "::ffff:192.168.1.20", "fe80::1", "2001:db8::1", "", undefined]) {
      expect(sameMachine(peer, { host: "localhost:4191" }), String(peer)).toBe(false);
    }
  });

  it("refuses a request that went through a proxy, whatever the forwarding header", () => {
    for (const header of ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-forwarded-port", "x-forwarded-prefix", "x-real-ip", "X-Forwarded-For"]) {
      expect(sameMachine("127.0.0.1", { host: "localhost:4191", [header]: "127.0.0.1" }), header).toBe(false);
    }
    // An empty header is still a header a proxy added.
    expect(sameMachine("127.0.0.1", { host: "localhost:4191", "x-forwarded-for": "" })).toBe(false);
  });

  it("refuses a Host that is not a loopback name, or none", () => {
    for (const host of ["evil.com", "evil.com:4191", "amber.example.com", "192.168.1.20:4191", "localhost.evil.com", "[2001:db8::1]:4191", "127.0.0.1.evil.com", "", "localhost:4191, evil.com"]) {
      expect(sameMachine("127.0.0.1", { host }), host).toBe(false);
    }
    expect(sameMachine("127.0.0.1", {})).toBe(false);
    expect(sameMachine("127.0.0.1", { host: ["localhost", "evil.com"] })).toBe(false);
  });
});

describe("isLoopbackAddress", () => {
  it("knows 127.0.0.0/8, ::1 and mapped loopback, and nothing else", () => {
    expect(["127.0.0.1", "127.255.255.254", "::1", "::ffff:127.0.0.1"].every(isLoopbackAddress)).toBe(true);
    expect(["0.0.0.0", "::", "128.0.0.1", "::ffff:10.0.0.1", "localhost", "not-an-ip"].some(isLoopbackAddress)).toBe(false);
  });
});
