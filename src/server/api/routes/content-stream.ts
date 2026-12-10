import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { Readable } from "node:stream";
import { z } from "zod";
import { streamSessionResponseSchema } from "../../../shared/dto/media.ts";
import type { ContentStreamService } from "../../application/content-stream.ts";
import { amberError, isAmberError } from "../../domain/errors.ts";
import type { RequestPrincipal } from "../../domain/user.ts";
import { principalOf } from "../auth.ts";
import { decideRange } from "../range.ts";
import { watchSessionDuringTransfer } from "../session-watch.ts";
import { parseInput, sendValidated } from "../validation.ts";
import { requestSignal } from "./contents.ts";

/** The relayed stream's route; its request log leaves out the query (play id and ticket). */
export const CONTENT_STREAM_ROUTE = "/api/contents/:id/stream";

const paramsSchema = z.object({ id: z.string().min(1).max(64) });
const streamQuerySchema = z.object({ play: z.string().min(1).max(64), ticket: z.string().min(1).max(128).optional() });

/** A refusal for lack of room carries the standard header as well as `details.retryAfterMs`. */
function withRetryAfter(reply: FastifyReply, error: unknown): unknown {
  const retryAfterMs = isAmberError(error) && error.appError.code === "rate_limited.stream_busy" ? error.appError.details?.["retryAfterMs"] : undefined;
  if (typeof retryAfterMs === "number") {
    void reply.header("retry-after", String(Math.ceil(retryAfterMs / 1000)));
  }
  return error;
}

/**
 * Online play of relayed platform streams (both modes): `POST /api/contents/:id/stream-session`
 * opens a play session; `GET | HEAD /api/contents/:id/stream?play=…` serves its bytes with the
 * range rules of `/api/media` (no range → 200, one range → 206, past the end → 416; HEAD from
 * the pinned length without asking the platform). A failure after the headers went out drops
 * the connection, so a short body is never taken for a complete one.
 */
export function registerContentStreamRoutes(app: FastifyInstance, deps: { contentStream: ContentStreamService }): void {
  app.post("/api/contents/:id/stream-session", async (request, reply) => {
    const { id } = parseInput(paramsSchema, request.params, "params");
    try {
      const session = await deps.contentStream.createSession(principalOf(request), id, request.sessionIdHash, requestSignal(reply));
      return sendValidated(reply, 200, streamSessionResponseSchema, session);
    } catch (error) {
      throw withRetryAfter(reply, error);
    }
  });

  const serve = async (request: FastifyRequest, reply: FastifyReply, withBody: boolean) => {
    const { id } = parseInput(paramsSchema, request.params, "params");
    const { play } = parseInput(streamQuerySchema, request.query, "query");
    const principal = principalOf(request);
    const media = deps.contentStream.describe(principal, id, play, request.sessionIdHash);
    const decision = decideRange(request.headers.range, media.totalBytes);
    reply.header("Accept-Ranges", "bytes");
    reply.header("Cache-Control", "no-store");
    if (decision.kind === "unsatisfiable") {
      reply.header("Content-Range", `bytes */${media.totalBytes}`);
      throw amberError("invalid_request", "range not satisfiable", { code: "invalid_request.range_not_satisfiable" });
    }
    const range = decision.kind === "partial" ? { start: decision.start, end: decision.end } : undefined;
    const length = range === undefined ? media.totalBytes : range.end - range.start + 1;
    const head = (): void => {
      reply.header("Content-Type", media.mimeType);
      reply.code(range === undefined ? 200 : 206).header("Content-Length", String(length));
      if (range !== undefined) {
        reply.header("Content-Range", `bytes ${range.start}-${range.end}/${media.totalBytes}`);
      }
    };
    if (!withBody) {
      head();
      return reply.send();
    }
    let transfer;
    try {
      transfer = await deps.contentStream.open(principal, id, play, request.sessionIdHash, range);
    } catch (error) {
      throw withRetryAfter(reply, error);
    }
    head();
    const body = Readable.from(transfer.body, { objectMode: false });
    const stopWatching = watchSessionDuringTransfer(request, () => transfer.close());
    const stop = (): void => {
      body.destroy(amberError("source_unreachable", "the online stream transfer was stopped"));
    };
    transfer.stopped.addEventListener("abort", stop, { once: true });
    // Released on whichever closes first. The client may have gone while the upstream was
    // being opened: its `close` has then already fired, and a body destroyed before anyone
    // reads it never runs the transfer's own cleanup, which would hold the connection slot.
    let released = false;
    const release = (): void => {
      if (!released) {
        released = true;
        stopWatching();
        transfer.stopped.removeEventListener("abort", stop);
        transfer.close();
      }
    };
    body.once("close", release);
    reply.raw.once("close", release);
    if (reply.raw.destroyed) {
      release();
      body.destroy();
      return reply;
    }
    return reply.send(body);
  };
  app.get(CONTENT_STREAM_ROUTE, { exposeHeadRoute: false }, (request, reply) => serve(request, reply, true));
  app.head(CONTENT_STREAM_ROUTE, (request, reply) => serve(request, reply, false));
}

/**
 * Local mode: authenticates a GET or HEAD of the stream route by its ticket, the one
 * credential a media element can carry there. Every other route and method gets `null`.
 */
export function streamTicketPrincipal(contentStream: ContentStreamService): (request: FastifyRequest) => RequestPrincipal | null {
  return (request) => {
    if ((request.method !== "GET" && request.method !== "HEAD") || request.routeOptions.url !== CONTENT_STREAM_ROUTE) {
      return null;
    }
    const params = paramsSchema.safeParse(request.params);
    const query = streamQuerySchema.safeParse(request.query);
    if (!params.success || !query.success || query.data.ticket === undefined) {
      return null;
    }
    return contentStream.ticketPrincipal(params.data.id, query.data.play, query.data.ticket);
  };
}
