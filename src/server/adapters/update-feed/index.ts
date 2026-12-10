import { z } from "zod";
import { UPDATE_MANIFEST_URL } from "../../../shared/app-identity.ts";
import { UPDATE_CHECK_TIMEOUT_MS } from "../../../shared/defaults.ts";
import { amberError, isAmberError } from "../../domain/errors.ts";
import { parseReleaseVersion } from "../../domain/release-version.ts";
import { OutboundHttpError, type OutboundHttpClient } from "../../ports/outbound-http.ts";
import type { PublishedRelease, UpdateFeed } from "../../ports/update-feed.ts";

/**
 * The feed's fixed `latest/download` URL answers with a redirect from the repository host to
 * the release asset host, so both are named here: on these hosts alone the request may use the
 * configured proxy, and every hop is still checked to be a public address.
 */
const FEED_HOSTS = ["github.com", "githubusercontent.com"] as const;

/** A manifest is a few kilobytes; anything far larger is not one and is not read further. */
const MAX_MANIFEST_BYTES = 256 * 1024;
/** Release notes longer than this are not a manifest Amber published. */
const MAX_NOTES_LENGTH = 20_000;

/**
 * The fields of the updater manifest Amber reads. Download URLs and signatures are present in
 * the manifest but never read: the server shows the release, it does not fetch it.
 */
const manifestSchema = z.object({
  version: z.string().refine((value) => parseReleaseVersion(value) !== undefined, "not a semantic version"),
  notes: z.string().max(MAX_NOTES_LENGTH).optional(),
  pub_date: z
    .string()
    .max(64)
    .refine((value) => Date.parse(value) >= 0, "not a date")
    .optional(),
});

function unreachable(message: string): Error {
  return amberError("source_unreachable", message);
}

/**
 * Reads the update manifest the desktop client checks, through the outbound HTTP client: the
 * request follows redirects with every hop re-checked by the network policy, the whole check
 * (headers and body) is bounded by one timeout, and the body by a size cap.
 */
export class HttpUpdateFeed implements UpdateFeed {
  private readonly http: OutboundHttpClient;
  private readonly url: string;
  private readonly timeoutMs: number;

  constructor(options: { http: OutboundHttpClient; url?: string; timeoutMs?: number }) {
    this.http = options.http;
    this.url = options.url ?? UPDATE_MANIFEST_URL;
    this.timeoutMs = options.timeoutMs ?? UPDATE_CHECK_TIMEOUT_MS;
  }

  async latest(signal?: AbortSignal): Promise<PublishedRelease> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
    let text: string;
    try {
      const response = await this.http.request({
        url: this.url,
        method: "GET",
        headers: { Accept: "application/json" },
        signal: combined,
        timeoutMs: this.timeoutMs,
        // A fixed public host: never a private or reserved address, whatever the allowlist says.
        publicOnly: true,
        trustedHosts: FEED_HOSTS,
      });
      if (response.status < 200 || response.status >= 300) {
        response.destroy?.();
        throw unreachable(`update feed answered HTTP ${response.status}`);
      }
      text = await readCapped(response.headers.get("content-length"), response.body, () => response.destroy?.());
    } catch (error) {
      if (error instanceof OutboundHttpError) {
        throw unreachable(timeout.aborted ? `update feed did not answer within ${this.timeoutMs} ms` : error.message);
      }
      if (isAmberError(error)) throw error;
      throw unreachable("update feed could not be read");
    }
    return parseManifest(text);
  }
}

async function readCapped(declared: string | undefined, body: AsyncIterable<Uint8Array>, discard: () => void): Promise<string> {
  if (Number(declared ?? Number.NaN) > MAX_MANIFEST_BYTES) {
    discard();
    throw unreachable("update manifest is too large");
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of body) {
    total += chunk.byteLength;
    if (total > MAX_MANIFEST_BYTES) {
      discard();
      throw unreachable("update manifest is too large");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseManifest(text: string): PublishedRelease {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw unreachable("update feed did not answer with JSON");
  }
  const parsed = manifestSchema.safeParse(json);
  if (!parsed.success) {
    throw unreachable("update feed did not answer with a usable manifest");
  }
  const { version, notes, pub_date: pubDate } = parsed.data;
  return {
    version: version.startsWith("v") ? version.slice(1) : version,
    ...(pubDate === undefined ? {} : { pubDate: Date.parse(pubDate) }),
    notes: notes ?? "",
  };
}
