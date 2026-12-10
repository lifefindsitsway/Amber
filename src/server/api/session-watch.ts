import type { FastifyRequest } from "fastify";
import { SSE_HEARTBEAT_MS } from "../../shared/defaults.ts";

/**
 * Server mode: keeps checking, while a long response is being sent (media file, download,
 * relayed stream), that the session behind the request is still good, and calls `onLapse`
 * once when it is not. A request is authenticated only when it starts, so without this a
 * file transfer begun before a password change or sign-out would run to its end. The checks
 * are the ones an SSE stream makes: the in-process revocation set, then the database re-check
 * at the heartbeat interval. Local mode (no session) watches nothing. The returned function
 * stops watching; call it when the response ends.
 */
export function watchSessionDuringTransfer(request: FastifyRequest, onLapse: () => void): () => void {
  const guard = request.sessionGuard;
  if (guard === null) {
    return () => {};
  }
  let stopped = false;
  const timer = setInterval(() => {
    if (stopped) {
      return;
    }
    if (guard.revoked() || !guard.valid()) {
      stop();
      onLapse();
    }
  }, SSE_HEARTBEAT_MS);
  timer.unref();
  const stop = (): void => {
    if (!stopped) {
      stopped = true;
      clearInterval(timer);
    }
  };
  return stop;
}
