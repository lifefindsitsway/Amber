import { join, sep } from "node:path";
import fastifyStatic from "@fastify/static";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { SERVER_CSP } from "../../shared/security/csp.ts";

/** Vite emits content-hashed bundles here; their URLs change whenever their bytes do. */
const HASHED_ASSETS_DIR = "assets";
const IMMUTABLE = "public, max-age=31536000, immutable";
const REVALIDATE = "no-cache";

/**
 * Browser features no page of Amber uses, switched off for the page and every frame in it.
 * Left at the browser default, because Amber or the platform players it embeds rely on them:
 * fullscreen, clipboard-read / clipboard-write, autoplay and picture-in-picture.
 */
export const PERMISSIONS_POLICY = [
  "accelerometer",
  "camera",
  "display-capture",
  "geolocation",
  "gyroscope",
  "hid",
  "magnetometer",
  "microphone",
  "midi",
  "payment",
  "publickey-credentials-get",
  "screen-wake-lock",
  "serial",
  "usb",
  "xr-spatial-tracking",
]
  .map((feature) => `${feature}=()`)
  .join(", ");

/**
 * One year, without `preload`: a preload listing outlives the deployment and cannot be
 * withdrawn quickly, which an operator should decide on, not Amber.
 */
export const STRICT_TRANSPORT_SECURITY = "max-age=31536000";

/**
 * Security headers on every server-mode response, set before routing so
 * rejections, static files and SSE streams (which copy the reply headers before they
 * hijack) all carry them. `hsts` only for a public deployment: its origin is https on a
 * real name, whereas a loopback origin may be plain http and must stay reachable as such.
 */
export function installSecurityHeaders(app: FastifyInstance, options: { hsts?: boolean } = {}): void {
  app.addHook("onRequest", async (_request, reply) => {
    reply.header("content-security-policy", SERVER_CSP);
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "strict-origin-when-cross-origin");
    // For browsers that predate CSP `frame-ancestors`.
    reply.header("x-frame-options", "DENY");
    reply.header("permissions-policy", PERMISSIONS_POLICY);
    if (options.hsts === true) {
      reply.header("strict-transport-security", STRICT_TRANSPORT_SECURITY);
    }
  });
}

/**
 * Serves the built SPA in server mode: `/api/**` stays the API, hashed bundles
 * are cached forever, everything else revalidates, and a GET outside `/api` that matches
 * no file is answered with `index.html` so deep links survive a reload. Local mode does
 * not use this; the desktop shell loads the SPA itself.
 */
export async function registerWebHosting(app: FastifyInstance, options: { root: string }): Promise<void> {
  const hashed = join(options.root, HASHED_ASSETS_DIR) + sep;
  await app.register(fastifyStatic, {
    root: options.root,
    prefix: "/",
    wildcard: true,
    index: ["index.html"],
    cacheControl: false,
    // `/api` never maps onto the file tree, even if a file of that name were built.
    allowedPath: (pathName) => !isApiPath(pathName),
    setHeaders: (reply, path) => {
      reply.header("cache-control", path.startsWith(hashed) ? IMMUTABLE : REVALIDATE);
    },
  });
}

/** The SPA fallback for the not-found handler: GET / HEAD outside `/api` get `index.html`. */
export function spaFallback(request: FastifyRequest, reply: FastifyReply): FastifyReply | undefined {
  if ((request.method !== "GET" && request.method !== "HEAD") || isApiPath(request.url)) {
    return undefined;
  }
  reply.header("cache-control", REVALIDATE);
  return reply.code(200).sendFile("index.html");
}

export function isApiPath(url: string): boolean {
  return url === "/api" || url.startsWith("/api/") || url.startsWith("/api?");
}
