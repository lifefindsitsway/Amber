import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { DirectOutboundHttpClient } from "../../../../src/server/adapters/outbound-http/direct.ts";
import { PlatformMediaRelay, type RelaySource } from "../../../../src/server/adapters/platform/relayed-stream.ts";
import { isAmberError } from "../../../../src/server/domain/errors.ts";
import { isRelayedMediaLapse, type RelayedBody, type RelayedMedia } from "../../../../src/server/ports/media-relay.ts";
import type { OutboundHttpClient, OutboundRequest, OutboundResponse } from "../../../../src/server/ports/outbound-http.ts";
import { useLocalServers, type LocalServer } from "../../../fixtures/http/local-server.ts";

// The relay asks for https URLs on CDN host names; a forwarding client sends them to a plain
// HTTP server on 127.0.0.1 started by the test, so nothing leaves the machine.
const serve = useLocalServers();

const CDN = "media.cdn.test";
const SOURCE: RelaySource = { allowedHosts: ["cdn.test"], trustedHosts: ["cdn.test"], headers: { Referer: "https://www.example.test/", Cookie: "TESTONLY_ck1=1" } };
/** Synthetic signed-URL parameters that must never surface in an error. */
const SECRETS = ["TESTONLY_xsec1", "TESTONLY_sign1", "TESTONLY_ck1"];
const mediaUrl = (path = "/v/file.mp4", host = CDN) => `https://${host}${path}?xsec_token=TESTONLY_xsec1&sign=TESTONLY_sign1`;

const BODY = Buffer.from(Array.from({ length: 5000 }, (_, index) => (index * 7 + 3) % 251));
const ETAG = '"TESTONLY_etag1"';

interface Recorded {
  host: string;
  path: string;
  headers: Record<string, string>;
  publicOnly: boolean | undefined;
  redirect: string | undefined;
}

/** Forwards every request to the local server, telling it the original host in `x-test-host`. */
function forwardingClient(server: LocalServer): OutboundHttpClient & { requests: Recorded[] } {
  const direct = new DirectOutboundHttpClient();
  const requests: Recorded[] = [];
  return {
    requests,
    request(request: OutboundRequest) {
      const url = new URL(request.url);
      requests.push({
        host: url.hostname,
        path: url.pathname,
        headers: Object.fromEntries(Object.entries(request.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value])),
        publicOnly: request.publicOnly,
        redirect: request.redirect,
      });
      return direct.request({ ...request, url: `http://127.0.0.1:${server.port}${url.pathname}${url.search}`, headers: { ...request.headers, "x-test-host": url.hostname } });
    },
  };
}

interface Behaviour {
  /** What the n-th request (from 0) gets instead of the well-behaved answer. */
  answer?: (n: number, request: IncomingMessage, response: ServerResponse) => boolean;
  body?: Buffer;
  etag?: string;
  type?: string;
  encoding?: string;
}

/** A CDN serving `body` with single ranges, unless `answer` takes the request over. */
async function cdn(behaviour: Behaviour = {}): Promise<{ server: LocalServer; http: ReturnType<typeof forwardingClient> }> {
  let count = 0;
  const server = await serve("127.0.0.1", (request, response) => {
    const n = count++;
    if (behaviour.answer?.(n, request, response) === true) {
      return;
    }
    const body = behaviour.body ?? BODY;
    const headers: Record<string, string> = { "Content-Type": behaviour.type ?? "video/mp4", ...(behaviour.etag === undefined ? {} : { ETag: behaviour.etag }) };
    if (behaviour.encoding !== undefined) {
      headers["Content-Encoding"] = behaviour.encoding;
    }
    const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? "");
    if (range === null) {
      response.writeHead(200, { ...headers, "Content-Length": String(body.length) });
      response.end(body);
      return;
    }
    const start = Number(range[1]);
    const end = Math.min(Number(range[2]), body.length - 1);
    response.writeHead(206, { ...headers, "Content-Range": `bytes ${start}-${end}/${body.length}`, "Content-Length": String(end - start + 1) });
    response.end(body.subarray(start, end + 1));
  });
  return { server, http: forwardingClient(server) };
}

const signal = () => new AbortController().signal;

async function readAll(body: RelayedBody): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of body.body) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function failure(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

function expectNoSecrets(error: unknown): void {
  const text = `${String(error)} ${error instanceof Error ? error.stack ?? "" : ""} ${isAmberError(error) ? JSON.stringify(error.appError) : ""}`;
  for (const secret of SECRETS) {
    expect(text).not.toContain(secret);
  }
}

async function pinned(behaviour: Behaviour = {}): Promise<{ relay: PlatformMediaRelay; media: RelayedMedia; http: ReturnType<typeof forwardingClient> }> {
  const { http } = await cdn(behaviour);
  const relay = new PlatformMediaRelay(http);
  const media = await relay.pin({ urls: [mediaUrl()], height: 720, declaredBytes: BODY.length }, SOURCE, signal());
  return { relay, media, http };
}

describe("PlatformMediaRelay.pin", () => {
  it("probes one byte without a cookie, asking for no content coding, and fixes length, type and tag", async () => {
    const { media, http } = await pinned({ etag: ETAG });
    expect(media).toMatchObject({ totalBytes: BODY.length, height: 720, mimeType: "video/mp4", etag: ETAG });
    expect(Object.keys(media.handle)).toEqual([]);
    expect(http.requests).toHaveLength(1);
    const [probe] = http.requests;
    expect(probe?.headers).toMatchObject({ range: "bytes=0-0", "accept-encoding": "identity", referer: "https://www.example.test/" });
    expect(probe?.headers["cookie"]).toBeUndefined();
    expect(probe).toMatchObject({ publicOnly: true, redirect: "manual" });
  });

  it("follows an allowed redirect and pins where it led; later ranges go straight there", async () => {
    const { http } = await cdn({
      answer: (_n, request, response) => {
        if (request.headers["x-test-host"] === "play.cdn.test") {
          response.writeHead(302, { Location: mediaUrl("/v/final.mp4", "edge.cdn.test") });
          response.end();
          return true;
        }
        return false;
      },
    });
    const relay = new PlatformMediaRelay(http);
    const media = await relay.pin({ urls: [mediaUrl("/play", "play.cdn.test")], height: 720 }, SOURCE, signal());
    expect(await readAll(await relay.open(media.handle, { start: 10, end: 19 }, signal()))).toEqual(BODY.subarray(10, 20));
    expect(http.requests.map((request) => request.host)).toEqual(["play.cdn.test", "edge.cdn.test", "edge.cdn.test"]);
  });

  it("never follows a redirect off the allowed hosts", async () => {
    const { http } = await cdn({
      answer: (_n, _request, response) => {
        response.writeHead(302, { Location: "https://evil.example/x.mp4?sign=TESTONLY_sign1" });
        response.end();
        return true;
      },
    });
    const error = await failure(new PlatformMediaRelay(http).pin({ urls: [mediaUrl()], height: 720 }, SOURCE, signal()));
    expect(isAmberError(error) && error.appError.code).toBe("network_blocked_by_policy.redirect");
    expect(http.requests.map((request) => request.host)).toEqual([CDN]);
    expectNoSecrets(error);
  });

  it("moves on to the next address when one fails, and refuses addresses off the allowed hosts unasked", async () => {
    const { http } = await cdn({
      answer: (_n, request, response) => {
        if (request.headers["x-test-host"] === "bad.cdn.test") {
          response.writeHead(403);
          response.end();
          return true;
        }
        return false;
      },
    });
    const media = await new PlatformMediaRelay(http).pin({ urls: ["https://elsewhere.example/a.mp4", mediaUrl("/a", "bad.cdn.test"), mediaUrl("/b", "good.cdn.test")], height: 720 }, SOURCE, signal());
    expect(media.totalBytes).toBe(BODY.length);
    expect(http.requests.map((request) => request.host)).toEqual(["bad.cdn.test", "good.cdn.test"]);
  });

  it("refuses a probe that ignores the range, codes the content, is no MP4 or has another length than declared", async () => {
    const cases: Array<[Behaviour, number | undefined]> = [
      [{ answer: (_n, _request, response) => (response.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": "4" }), response.end("abcd"), true) }, undefined],
      [{ encoding: "gzip" }, undefined],
      [{ type: "text/html" }, undefined],
      [{}, BODY.length + 1],
    ];
    for (const [behaviour, declaredBytes] of cases) {
      const { http } = await cdn(behaviour);
      const error = await failure(new PlatformMediaRelay(http).pin({ urls: [mediaUrl()], height: 720, ...(declaredBytes === undefined ? {} : { declaredBytes }) }, SOURCE, signal()));
      expect(isAmberError(error) && error.appError.code).toBe("source_unreachable");
      expectNoSecrets(error);
    }
  });
});

describe("PlatformMediaRelay.open", () => {
  it("relays a single range as the platform's 206, exactly its bytes", async () => {
    const { relay, media, http } = await pinned();
    expect(await readAll(await relay.open(media.handle, { start: 100, end: 1099 }, signal()))).toEqual(BODY.subarray(100, 1100));
    expect(http.requests[1]?.headers).toMatchObject({ range: "bytes=100-1099", "accept-encoding": "identity" });
    expect(http.requests[1]?.headers["cookie"]).toBeUndefined();
  });

  it("accepts a 200 with the whole file only when the whole file was asked for", async () => {
    const ignoring: Behaviour = {
      answer: (n, _request, response) => {
        if (n === 0) {
          return false;
        }
        response.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": String(BODY.length) });
        response.end(BODY);
        return true;
      },
    };
    const whole = await pinned(ignoring);
    expect(await readAll(await whole.relay.open(whole.media.handle, undefined, signal()))).toEqual(BODY);
    expect(whole.http.requests[1]?.headers["range"]).toBe(`bytes=0-${BODY.length - 1}`);
    const partial = await pinned(ignoring);
    const error = await failure(partial.relay.open(partial.media.handle, { start: 10, end: 19 }, signal()));
    expect(isAmberError(error) && error.appError.code).toBe("source_unreachable");
    expect(isRelayedMediaLapse(error)).toBe(false);
  });

  it("lapses on 403, 404 and 410 as an expired link, and on a changed length, 416 or entity tag", async () => {
    for (const status of [403, 404, 410]) {
      const { relay, media } = await pinned({ answer: (n, _request, response) => n > 0 && (response.writeHead(status), response.end(), true) });
      const error = await failure(relay.open(media.handle, { start: 0, end: 9 }, signal()));
      expect(isAmberError(error) && error.appError.code, String(status)).toBe("invalid_request.link_expired");
      expect(isRelayedMediaLapse(error)).toBe(true);
      expectNoSecrets(error);
    }
    const shorter = BODY.subarray(0, 4000);
    const changes: Behaviour[] = [
      { answer: (n, _request, response) => n > 0 && (response.writeHead(206, { "Content-Type": "video/mp4", "Content-Range": `bytes 0-9/${shorter.length}`, "Content-Length": "10" }), response.end(shorter.subarray(0, 10)), true) },
      { answer: (n, _request, response) => n > 0 && (response.writeHead(416, { "Content-Range": `bytes */${shorter.length}` }), response.end(), true) },
      { answer: (n, _request, response) => n > 0 && (response.writeHead(206, { "Content-Type": "video/mp4", ETag: '"TESTONLY_etag2"', "Content-Range": `bytes 0-9/${BODY.length}`, "Content-Length": "10" }), response.end(BODY.subarray(0, 10)), true), etag: ETAG },
    ];
    for (const behaviour of changes) {
      const { relay, media } = await pinned(behaviour);
      const error = await failure(relay.open(media.handle, { start: 0, end: 9 }, signal()));
      expect(isRelayedMediaLapse(error)).toBe(true);
    }
    // A whole-file 200 of another length is a changed file too.
    const grown = await pinned({ answer: (n, _request, response) => n > 0 && (response.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": "6000" }), response.end(Buffer.alloc(6000)), true) });
    expect(isRelayedMediaLapse(await failure(grown.relay.open(grown.media.handle, undefined, signal())))).toBe(true);
  });

  it("refuses a coded body, another type, another range or a length that does not fit, without lapsing", async () => {
    const answers: Array<(response: ServerResponse) => void> = [
      (response) => (response.writeHead(206, { "Content-Type": "video/mp4", "Content-Encoding": "gzip", "Content-Range": `bytes 0-9/${BODY.length}`, "Content-Length": "10" }), response.end(BODY.subarray(0, 10))),
      (response) => (response.writeHead(206, { "Content-Type": "text/html", "Content-Range": `bytes 0-9/${BODY.length}`, "Content-Length": "10" }), response.end(BODY.subarray(0, 10))),
      (response) => (response.writeHead(206, { "Content-Type": "video/mp4", "Content-Range": `bytes 1-10/${BODY.length}`, "Content-Length": "10" }), response.end(BODY.subarray(1, 11))),
      (response) => (response.writeHead(206, { "Content-Type": "video/mp4", "Content-Range": `bytes 0-9/${BODY.length}`, "Content-Length": "8" }), response.end(BODY.subarray(0, 8))),
      (response) => (response.writeHead(503), response.end()),
    ];
    for (const answer of answers) {
      const { relay, media } = await pinned({ answer: (n, _request, response) => n > 0 && (answer(response), true) });
      const error = await failure(relay.open(media.handle, { start: 0, end: 9 }, signal()));
      expect(isAmberError(error) && error.appError.code).toBe("source_unreachable");
      expect(isRelayedMediaLapse(error)).toBe(false);
    }
  });

  it("fails, never ending quietly, when the body breaks off", async () => {
    const { relay, media } = await pinned({
      answer: (n, _request, response) => {
        if (n === 0) {
          return false;
        }
        response.writeHead(206, { "Content-Type": "video/mp4", "Content-Range": `bytes 0-999/${BODY.length}`, "Content-Length": "1000" });
        response.write(BODY.subarray(0, 300), () => response.socket?.destroy());
        return true;
      },
    });
    const opened = await relay.open(media.handle, { start: 0, end: 999 }, signal());
    const error = await failure(readAll(opened));
    expect(isAmberError(error) && error.appError.code).toBe("source_unreachable");
  });
});

describe("PlatformMediaRelay bodies a socket cannot show", () => {
  /** A client whose first answer is a good probe of a 100-byte file and whose later answers come from `later`. */
  function scripted(later: () => OutboundResponse): OutboundHttpClient & { destroyed: number } {
    let calls = 0;
    const client = {
      destroyed: 0,
      async request(_request: OutboundRequest): Promise<OutboundResponse> {
        calls += 1;
        if (calls === 1) {
          return {
            status: 206,
            headers: new Map(Object.entries({ "content-type": "video/mp4", "content-range": "bytes 0-0/100", "content-length": "1" })),
            body: (async function* () {
              yield Buffer.from("x");
            })(),
            text: async () => "",
          };
        }
        return later();
      },
    };
    return client;
  }

  it("fails a body longer or shorter than declared", async () => {
    for (const chunks of [[Buffer.alloc(6), Buffer.alloc(6)], [Buffer.alloc(4)]]) {
      const client = scripted(() => ({
        status: 206,
        headers: new Map(Object.entries({ "content-type": "video/mp4", "content-range": "bytes 0-9/100", "content-length": "10" })),
        body: (async function* () {
          yield* chunks;
        })(),
        text: async () => "",
        destroy: () => {
          client.destroyed += 1;
        },
      }));
      const relay = new PlatformMediaRelay(client);
      const media = await relay.pin({ urls: [mediaUrl()], height: 720 }, SOURCE, signal());
      const error = await failure(readAll(await relay.open(media.handle, { start: 0, end: 9 }, signal())));
      expect(isAmberError(error) && error.appError.code).toBe("source_unreachable");
      expect(client.destroyed).toBeGreaterThan(0);
    }
  });

  it("fails a body that stalls for the stall timeout, the timer running only while waiting for the platform", async () => {
    const timers: Array<{ callback: () => void; ms: number; cleared: boolean }> = [];
    let release: (() => void) | undefined;
    const client = scripted(() => ({
      status: 206,
      headers: new Map(Object.entries({ "content-type": "video/mp4", "content-range": "bytes 0-9/100", "content-length": "10" })),
      body: (async function* () {
        yield Buffer.alloc(5);
        await new Promise<void>((resolve) => (release = resolve));
        throw new Error("aborted");
      })(),
      text: async () => "",
      destroy: () => release?.(),
    }));
    const relay = new PlatformMediaRelay(client, {
      stallTimeoutMs: 1234,
      setTimer: (callback, ms) => {
        const timer = { callback, ms, cleared: false };
        timers.push(timer);
        return timer;
      },
      clearTimer: (handle) => {
        (handle as { cleared: boolean }).cleared = true;
      },
    });
    const media = await relay.pin({ urls: [mediaUrl()], height: 720 }, SOURCE, signal());
    const opened = await relay.open(media.handle, { start: 0, end: 9 }, signal());
    const iterator = opened.body[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toHaveLength(5);
    // While the reader holds the chunk no timer runs.
    expect(timers.every((timer) => timer.cleared)).toBe(true);
    const next = iterator.next();
    await new Promise((resolve) => setImmediate(resolve));
    const running = timers.filter((timer) => !timer.cleared);
    expect(running.map((timer) => timer.ms)).toEqual([1234]);
    running[0]?.callback();
    release?.();
    const error = await failure(next);
    expect(isAmberError(error) && error.message).toMatch(/received nothing for 1234 ms/);
  });
});
