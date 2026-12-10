import { describe, expect, it } from "vitest";
import { checkDeployment, deploymentSummary, isPublicDeployment, parseListenPublic, type DeploymentFacts } from "../../src/server/deployment.ts";

const facts = (overrides: Partial<DeploymentFacts>): DeploymentFacts => ({
  listenHost: "127.0.0.1",
  publicOrigin: "http://localhost:4191",
  trustedProxyCidrs: [],
  listenPublic: false,
  ...overrides,
});

describe("checkDeployment", () => {
  it("allows loopback listening behind a loopback origin, with or without trusted proxies", () => {
    for (const listenHost of ["127.0.0.1", "localhost", "::1", "[::1]", "127.0.0.2"]) {
      for (const publicOrigin of ["http://localhost:4191", "http://127.0.0.1:4191", "https://localhost"]) {
        expect(() => checkDeployment(facts({ listenHost, publicOrigin })), `${listenHost} ${publicOrigin}`).not.toThrow();
      }
    }
    expect(() => checkDeployment(facts({ trustedProxyCidrs: ["127.0.0.1/32"] }))).not.toThrow();
  });

  it("allows loopback listening behind an https domain once the proxy is trusted", () => {
    expect(() => checkDeployment(facts({ publicOrigin: "https://amber.example.com", trustedProxyCidrs: ["127.0.0.1/32"] }))).not.toThrow();
    expect(() => checkDeployment(facts({ listenHost: "::1", publicOrigin: "https://amber.example.com:8443", trustedProxyCidrs: ["::1/128"] }))).not.toThrow();
  });

  it("refuses listening beyond loopback behind a loopback origin, even with AMBER_LISTEN_PUBLIC=1", () => {
    for (const listenHost of ["0.0.0.0", "::", "192.168.1.5"]) {
      for (const listenPublic of [false, true]) {
        expect(() => checkDeployment(facts({ listenHost, listenPublic })), `${listenHost} ${listenPublic}`).toThrow(/AMBER_HOST=.*loopback host/u);
      }
    }
  });

  it("refuses listening beyond loopback behind an https domain unless AMBER_LISTEN_PUBLIC=1", () => {
    const publicFacts = { publicOrigin: "https://amber.example.com", trustedProxyCidrs: ["10.0.0.0/8"] };
    for (const listenHost of ["0.0.0.0", "::", "10.0.0.7"]) {
      expect(() => checkDeployment(facts({ ...publicFacts, listenHost })), listenHost).toThrow(/AMBER_LISTEN_PUBLIC=1/u);
      expect(() => checkDeployment(facts({ ...publicFacts, listenHost, listenPublic: true })), listenHost).not.toThrow();
    }
  });

  it("refuses a public deployment without a trusted proxy", () => {
    expect(() => checkDeployment(facts({ publicOrigin: "https://amber.example.com" }))).toThrow(/AMBER_TRUSTED_PROXY_CIDRS/u);
    expect(() => checkDeployment(facts({ listenHost: "0.0.0.0", listenPublic: true, publicOrigin: "https://amber.example.com" }))).toThrow(/AMBER_TRUSTED_PROXY_CIDRS/u);
  });

  it("refuses trusted proxy ranges reaching beyond loopback and private networks, or malformed ones", () => {
    for (const cidr of ["0.0.0.0/0", "::/0", "8.8.8.0/24", "10.0.0.0/7", "172.0.0.0/8", "192.168.0.0/15", "2001:db8::/32", "fe80::/10", "100.64.0.0/10", "10.0.0.0", "nonsense/8"]) {
      expect(() => checkDeployment(facts({ publicOrigin: "https://amber.example.com", trustedProxyCidrs: [cidr] })), cidr).toThrow(/AMBER_TRUSTED_PROXY_CIDRS/u);
      // The range rule holds for a loopback deployment too.
      expect(() => checkDeployment(facts({ trustedProxyCidrs: [cidr] })), cidr).toThrow(/AMBER_TRUSTED_PROXY_CIDRS/u);
    }
    expect(() =>
      checkDeployment(facts({ publicOrigin: "https://amber.example.com", trustedProxyCidrs: ["127.0.0.1/32", "10.1.0.0/16", "172.18.0.0/16", "192.168.1.0/24", "fd00::/8", "::1/128"] })),
    ).not.toThrow();
  });
});

describe("isPublicDeployment", () => {
  it("is a public deployment exactly when the origin's host is not loopback", () => {
    for (const origin of ["http://localhost:4191", "http://127.0.0.1:4191", "https://localhost", "http://[::1]:4191"]) expect(isPublicDeployment(origin), origin).toBe(false);
    for (const origin of ["https://amber.example.com", "https://192.168.1.5:4191", "https://localhost.example.com", "not a url"]) expect(isPublicDeployment(origin), origin).toBe(true);
  });
});

describe("parseListenPublic", () => {
  it("reads 1 as on, unset, empty or 0 as off, and stops on anything else", () => {
    expect(parseListenPublic("1")).toBe(true);
    for (const value of [undefined, "", "0"]) expect(parseListenPublic(value), String(value)).toBe(false);
    for (const value of ["yes", "true", " 1"]) expect(() => parseListenPublic(value), value).toThrow(/AMBER_LISTEN_PUBLIC/u);
  });
});

describe("deploymentSummary", () => {
  it("names the listening address, the public origin, the trusted proxies and the host browser", () => {
    expect(deploymentSummary({ listenHost: "127.0.0.1", port: 4191, publicOrigin: "https://amber.example.com", trustedProxyCidrs: ["127.0.0.1/32"], hostBrowser: false })).toEqual({
      listen: "127.0.0.1:4191",
      publicOrigin: "https://amber.example.com",
      publicDeployment: true,
      trustedProxies: ["127.0.0.1/32"],
      hostBrowser: false,
    });
    expect(deploymentSummary({ listenHost: "::1", port: 4191, publicOrigin: "http://localhost:4191", trustedProxyCidrs: [], hostBrowser: true })).toMatchObject({
      listen: "[::1]:4191",
      publicDeployment: false,
      hostBrowser: true,
    });
  });
});
