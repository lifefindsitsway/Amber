import { createHash, randomBytes } from "node:crypto";
import { SESSION_ABSOLUTE_MAX_DAYS, SESSION_SLIDING_DAYS } from "../../shared/defaults.ts";
import type { Session } from "./runtime-support.ts";

/** Bytes of entropy in an opaque session id. */
const SESSION_ID_BYTES = 32;
const MS_PER_DAY = 86_400_000;

/** A new high-entropy opaque session id for the cookie; only its hash is ever stored. */
export function newSessionId(): string {
  return randomBytes(SESSION_ID_BYTES).toString("base64url");
}

/** The stored form of a session id: SHA-256, hex. */
export function hashSessionId(sessionId: string): string {
  return createHash("sha256").update(sessionId, "utf8").digest("hex");
}

/** `__Host-` binds the cookie to this exact origin: Secure, Path=/ and no Domain are mandatory. */
export const SESSION_COOKIE = "__Host-amber-session";

/**
 * The hard end of a session: `SESSION_ABSOLUTE_MAX_DAYS` after it was created, however
 * often it was used. Sessions stored with a later `expiresAt` end here as well.
 */
export function sessionDeadline(createdAt: number): number {
  return createdAt + SESSION_ABSOLUTE_MAX_DAYS * MS_PER_DAY;
}

/** The expiry a session gets when created or used at `now`: `SESSION_SLIDING_DAYS` ahead, never past its deadline. */
export function slidingExpiry(createdAt: number, now: number): number {
  return Math.min(now + SESSION_SLIDING_DAYS * MS_PER_DAY, sessionDeadline(createdAt));
}

/** A stored session still admits requests at `now`: not revoked, not expired, not past its deadline. */
export function isSessionLive(session: Session, now: number): boolean {
  return session.revokedAt === undefined && session.expiresAt > now && sessionDeadline(session.createdAt) > now;
}
