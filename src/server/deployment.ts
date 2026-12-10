import { isLoopbackAddress, parseTrustedProxyCidr } from "./api/client-ip.ts";

/**
 * The start-up check of a server-mode deployment. A public origin whose host is not
 * loopback means the server is reached from the internet, through a reverse proxy that
 * terminates TLS; there is no separate run mode for it. The combinations allowed:
 *
 * | listens on   | public origin      | verdict                                  |
 * |--------------|--------------------|------------------------------------------|
 * | loopback     | http(s) loopback   | allowed (development on this machine)    |
 * | loopback     | https domain       | allowed (proxy on the same machine)      |
 * | not loopback | loopback           | refused                                  |
 * | not loopback | https domain       | only with `AMBER_LISTEN_PUBLIC=1`        |
 * | any          | http domain        | refused (by `parsePublicOrigin`)         |
 *
 * A public deployment must name its proxy in `AMBER_TRUSTED_PROXY_CIDRS`: otherwise every
 * request seems to come from the proxy and per-address login throttling becomes one global
 * lock. Every trusted range must lie inside loopback or private networks.
 */
export interface DeploymentFacts {
  /** `AMBER_HOST`, defaulted. */
  listenHost: string;
  /** `AMBER_PUBLIC_ORIGIN`, already validated as an origin. */
  publicOrigin: string;
  trustedProxyCidrs: readonly string[];
  /** `AMBER_LISTEN_PUBLIC=1`. */
  listenPublic: boolean;
}

/** `localhost`, `127.x.x.x` or `::1`, bracketed or not. */
export function isLoopbackHostName(host: string): boolean {
  const name = host.toLowerCase();
  return name === "localhost" || isLoopbackAddress(name.replace(/^\[(.*)\]$/u, "$1"));
}

/** Whether the public origin names a host other than loopback: the server faces the internet. */
export function isPublicDeployment(publicOrigin: string): boolean {
  let host: string;
  try {
    host = new URL(publicOrigin).hostname;
  } catch {
    return true;
  }
  return !isLoopbackHostName(host);
}

/**
 * `AMBER_LISTEN_PUBLIC`: unset, empty or `0` is off, `1` allows listening beyond loopback
 * behind an https origin; anything else is a configuration error.
 */
export function parseListenPublic(value: string | undefined): boolean {
  if (value === undefined || value === "" || value === "0") {
    return false;
  }
  if (value === "1") {
    return true;
  }
  throw new Error("AMBER_LISTEN_PUBLIC must be 1 or 0");
}

/** Throws an error naming the variables to change when the deployment is not one of the allowed combinations. */
export function checkDeployment(facts: DeploymentFacts): void {
  const listensOnLoopback = isLoopbackHostName(facts.listenHost);
  const publicDeployment = isPublicDeployment(facts.publicOrigin);
  if (!listensOnLoopback && !publicDeployment) {
    throw new Error(
      `AMBER_HOST=${facts.listenHost} listens beyond loopback while AMBER_PUBLIC_ORIGIN=${facts.publicOrigin} names a loopback host; ` +
        "listen on 127.0.0.1, or set AMBER_PUBLIC_ORIGIN to the https:// origin visitors use",
    );
  }
  if (!listensOnLoopback && !facts.listenPublic) {
    throw new Error(
      `AMBER_HOST=${facts.listenHost} listens beyond loopback; put a reverse proxy on this machine and listen on 127.0.0.1, ` +
        "or set AMBER_LISTEN_PUBLIC=1 to accept connections from other machines",
    );
  }
  if (publicDeployment && facts.trustedProxyCidrs.length === 0) {
    throw new Error(
      `AMBER_PUBLIC_ORIGIN=${facts.publicOrigin} is a public deployment, which needs its reverse proxy in AMBER_TRUSTED_PROXY_CIDRS ` +
        "(127.0.0.1/32 for a proxy on this machine)",
    );
  }
  for (const cidr of facts.trustedProxyCidrs) {
    try {
      parseTrustedProxyCidr(cidr);
    } catch (error) {
      throw new Error(`AMBER_TRUSTED_PROXY_CIDRS: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** The one start-up line describing the deployment; no secret is part of it. */
export function deploymentSummary(facts: Pick<DeploymentFacts, "listenHost" | "publicOrigin" | "trustedProxyCidrs"> & { port: number; hostBrowser: boolean }): Record<string, unknown> {
  return {
    listen: `${facts.listenHost.includes(":") && !facts.listenHost.startsWith("[") ? `[${facts.listenHost}]` : facts.listenHost}:${facts.port}`,
    publicOrigin: facts.publicOrigin,
    publicDeployment: isPublicDeployment(facts.publicOrigin),
    trustedProxies: facts.trustedProxyCidrs,
    hostBrowser: facts.hostBrowser,
  };
}
