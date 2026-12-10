import type { FastifyRequest } from "fastify";
import { UPLOAD_STALL_TIMEOUT_MS } from "../../shared/defaults.ts";

/** Progress checks per timeout: a stall is noticed at most a quarter of the timeout late. */
const CHECKS_PER_TIMEOUT = 4;

/** Why a streamed upload was cut: its client sent nothing for the stall timeout. */
export class UploadStalledError extends Error {
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`upload stalled: no data for ${timeoutMs} ms`);
    this.name = "UploadStalledError";
    this.timeoutMs = timeoutMs;
  }
}

/**
 * Ends a streamed upload whose client stops sending: once no byte has arrived for
 * `timeoutMs` while Amber was waiting for one, the request is destroyed, which ends the
 * connection and fails the body stream, so the route's ordinary interrupted-upload path
 * removes what was written. Call it at the start of a route that reads its body as a stream.
 *
 * Only the client's silence counts: bytes already received but not yet consumed (the
 * request's buffer is not empty, so the server is the one behind, e.g. writing to a slow
 * disk) are not a stall. A whole-request timeout would not do: a large upload on a slow
 * line legitimately takes hours.
 */
export function abortStalledUpload(request: FastifyRequest, timeoutMs: number = UPLOAD_STALL_TIMEOUT_MS): void {
  const raw = request.raw;
  const socket = raw.socket as typeof raw.socket | null;
  if (raw.complete || raw.destroyed || socket === null) {
    return;
  }
  let lastBytesRead = socket.bytesRead;
  let idleChecks = 0;
  const timer = setInterval(() => {
    if (raw.complete || raw.destroyed || socket.destroyed) {
      stop();
      return;
    }
    const bytesRead = socket.bytesRead;
    if (bytesRead !== lastBytesRead || raw.readableLength > 0) {
      lastBytesRead = bytesRead;
      idleChecks = 0;
      return;
    }
    idleChecks += 1;
    if (idleChecks >= CHECKS_PER_TIMEOUT) {
      stop();
      raw.destroy(new UploadStalledError(timeoutMs));
    }
  }, timeoutMs / CHECKS_PER_TIMEOUT);
  timer.unref();
  function stop(): void {
    clearInterval(timer);
  }
  // `end` and `close` listeners leave the stream's flow alone, unlike `data`.
  raw.once("end", stop);
  raw.once("close", stop);
}
