import { BlockList, isIP } from "node:net";

/**
 * The client address used by login rate limiting: the socket peer, unless
 * that peer is a trusted proxy (`AMBER_TRUSTED_PROXY_CIDRS`), in which case the rightmost
 * `X-Forwarded-For` hop, the one that proxy appended. Hops further left are client-supplied
 * and never trusted.
 */
export class ClientIpResolver {
  private readonly trusted = new BlockList();
  private readonly any: boolean;

  /** Throws on a malformed CIDR so a bad configuration fails start-up. */
  constructor(trustedProxyCidrs: readonly string[] = []) {
    for (const cidr of trustedProxyCidrs) {
      const [address, prefix] = cidr.trim().split("/");
      const family = address === undefined ? 0 : isIP(address);
      const bits = Number(prefix);
      if (family === 0 || prefix === undefined || !Number.isInteger(bits) || bits < 0 || bits > (family === 4 ? 32 : 128)) {
        throw new Error(`invalid trusted proxy CIDR: ${cidr}`);
      }
      this.trusted.addSubnet(address as string, bits, family === 4 ? "ipv4" : "ipv6");
    }
    this.any = trustedProxyCidrs.length > 0;
  }

  resolve(peer: string | undefined, forwardedFor: string | string[] | undefined): string {
    const address = unmapped(peer ?? "");
    if (!this.any || !this.isTrusted(address) || forwardedFor === undefined) {
      return address;
    }
    const hops = (Array.isArray(forwardedFor) ? forwardedFor.join(",") : forwardedFor).split(",").map((hop) => hop.trim());
    const last = unmapped(hops.at(-1) ?? "");
    return isIP(last) === 0 ? address : last;
  }

  private isTrusted(address: string): boolean {
    const family = isIP(address);
    return family !== 0 && this.trusted.check(address, family === 4 ? "ipv4" : "ipv6");
  }
}

/** Parses the comma-separated `AMBER_TRUSTED_PROXY_CIDRS`; unset or blank means none. */
export function parseTrustedProxyCidrs(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

/** `::ffff:192.0.2.1` → `192.0.2.1`, so IPv4 CIDRs match dual-stack sockets. */
function unmapped(address: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/iu.exec(address);
  return mapped?.[1] ?? address;
}

/** Request headers a proxy adds; any of them means the request did not come straight from this machine. */
const FORWARDING_HEADERS = ["forwarded", "x-real-ip"];
const FORWARDED_PREFIX = "x-forwarded-";
/** `::1` in any of its spellings. */
const IPV6_LOOPBACK = new BlockList();
IPV6_LOOPBACK.addAddress("::1", "ipv6");

/**
 * Whether a request comes from a browser on the machine running Amber, with nothing in
 * between: the socket peer is a loopback address, the request carries no forwarding header
 * at all (`Forwarded`, `X-Forwarded-*`, `X-Real-IP`) and its `Host` names a loopback host
 * (`localhost`, `127.x.x.x`, `[::1]`, any port). A reverse proxy on the same machine connects
 * from loopback too, which is why both header checks are needed; a `Host` naming the
 * machine's public name means the page was opened through it.
 */
export function isSameMachineRequest(request: { peer: string | undefined; headers: Readonly<Record<string, string | string[] | undefined>> }): boolean {
  if (!isLoopbackAddress(request.peer ?? "")) {
    return false;
  }
  for (const [name, value] of Object.entries(request.headers)) {
    const lower = name.toLowerCase();
    if (value !== undefined && (FORWARDING_HEADERS.includes(lower) || lower.startsWith(FORWARDED_PREFIX))) {
      return false;
    }
  }
  const host = request.headers["host"];
  return typeof host === "string" && isLoopbackHostHeader(host);
}

/** `127.0.0.0/8`, `::1`, or an IPv4-mapped `::ffff:127.x.x.x`. */
export function isLoopbackAddress(address: string): boolean {
  const plain = unmapped(address);
  if (isIP(plain) === 4) {
    return plain.startsWith("127.");
  }
  return isIP(plain) === 6 && IPV6_LOOPBACK.check(plain, "ipv6");
}

/** A `Host` header naming a loopback host, with or without a port. */
function isLoopbackHostHeader(host: string): boolean {
  const value = host.trim().toLowerCase();
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/u.exec(value);
  if (bracketed !== null) {
    const address = bracketed[1] as string;
    return isIP(address) === 6 && IPV6_LOOPBACK.check(address, "ipv6");
  }
  const name = /^([^:]+)(?::\d+)?$/u.exec(value)?.[1];
  if (name === undefined) {
    return false;
  }
  return name === "localhost" || (isIP(name) === 4 && name.startsWith("127."));
}
