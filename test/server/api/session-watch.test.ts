import type { FastifyRequest } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { watchSessionDuringTransfer } from "../../../src/server/api/session-watch.ts";
import { SSE_HEARTBEAT_MS } from "../../../src/shared/defaults.ts";

function requestWith(guard: { revoked(): boolean; valid(): boolean } | null): FastifyRequest {
  return { sessionGuard: guard } as unknown as FastifyRequest;
}

describe("watchSessionDuringTransfer", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("calls back once when the session is revoked or no longer valid", () => {
    let revoked = false;
    const onLapse = vi.fn();
    watchSessionDuringTransfer(requestWith({ revoked: () => revoked, valid: () => true }), onLapse);
    vi.advanceTimersByTime(SSE_HEARTBEAT_MS * 2);
    expect(onLapse).not.toHaveBeenCalled();
    revoked = true;
    vi.advanceTimersByTime(SSE_HEARTBEAT_MS * 3);
    expect(onLapse).toHaveBeenCalledTimes(1);

    const onInvalid = vi.fn();
    watchSessionDuringTransfer(requestWith({ revoked: () => false, valid: () => false }), onInvalid);
    vi.advanceTimersByTime(SSE_HEARTBEAT_MS);
    expect(onInvalid).toHaveBeenCalledTimes(1);
  });

  it("stops checking once stopped, and watches nothing without a session", () => {
    const valid = vi.fn(() => false);
    const onLapse = vi.fn();
    const stop = watchSessionDuringTransfer(requestWith({ revoked: () => false, valid }), onLapse);
    stop();
    vi.advanceTimersByTime(SSE_HEARTBEAT_MS * 3);
    expect(valid).not.toHaveBeenCalled();
    expect(onLapse).not.toHaveBeenCalled();
    expect(() => watchSessionDuringTransfer(requestWith(null), onLapse)()).not.toThrow();
  });
});
