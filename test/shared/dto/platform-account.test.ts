import { describe, expect, it } from "vitest";
import {
  platformAccountDtoSchema,
  platformAccountListDtoSchema,
  platformCheckDtoSchema,
  platformHostLoginAttemptDtoSchema,
  platformHostLoginStatusDtoSchema,
  platformQrAttemptDtoSchema,
  platformQrStatusDtoSchema,
} from "../../../src/shared/dto/platform-account.ts";

describe("platform account DTOs", () => {
  it("describe an account by status only, never by its cookie", () => {
    const shapeKeys = Object.keys(platformAccountDtoSchema.shape);
    expect(shapeKeys.sort()).toEqual(["checkedAt", "credentialStatus", "hasCredential", "platform", "status"]);
    const parsed = platformAccountDtoSchema.parse({ platform: "bilibili", credentialStatus: "configured", hasCredential: true, status: "unknown", cookies: "<placeholder>" });
    expect(parsed).not.toHaveProperty("cookies");
  });

  it("accept an absent account and reject unknown platforms and statuses", () => {
    const methods = { hostLogin: [], browserCookies: [], qrLogin: ["bilibili"] };
    expect(platformAccountListDtoSchema.safeParse({ accounts: [{ platform: "youtube", credentialStatus: "missing", hasCredential: false }], methods }).success).toBe(true);
    // The login methods are part of every list: a client never has to guess them from the run mode.
    expect(platformAccountListDtoSchema.safeParse({ accounts: [] }).success).toBe(false);
    expect(platformAccountListDtoSchema.safeParse({ accounts: [], methods: { ...methods, hostLogin: ["vimeo"] } }).success).toBe(false);
    expect(platformAccountDtoSchema.safeParse({ platform: "vimeo", credentialStatus: "missing", hasCredential: false }).success).toBe(false);
    expect(platformCheckDtoSchema.safeParse({ status: "valid" }).success).toBe(true);
    expect(platformCheckDtoSchema.safeParse({ status: "ok" }).success).toBe(false);
  });

  it("describe a QR attempt and its four states", () => {
    expect(platformQrAttemptDtoSchema.safeParse({ attemptId: "a1", qrUrl: "https://example.com/qr", expiresAt: 1 }).success).toBe(true);
    expect(platformQrAttemptDtoSchema.safeParse({ attemptId: "", qrUrl: "https://example.com/qr", expiresAt: 1 }).success).toBe(false);
    for (const status of ["pending", "scanned", "confirmed", "expired"]) {
      expect(platformQrStatusDtoSchema.safeParse({ status }).success).toBe(true);
    }
    expect(platformQrStatusDtoSchema.safeParse({ status: "valid" }).success).toBe(false);
  });

  it("describe a host-browser login attempt by enum values only", () => {
    expect(platformHostLoginAttemptDtoSchema.safeParse({ attemptId: "a1", expiresAt: 1 }).success).toBe(true);
    expect(platformHostLoginAttemptDtoSchema.safeParse({ attemptId: "", expiresAt: 1 }).success).toBe(false);
    for (const status of ["waiting", "checking", "confirmed", "closed", "expired", "cancelled"]) {
      expect(platformHostLoginStatusDtoSchema.safeParse({ status }).success).toBe(true);
    }
    expect(platformHostLoginStatusDtoSchema.safeParse({ status: "failed", reason: "no_display" }).success).toBe(true);
    expect(platformHostLoginStatusDtoSchema.safeParse({ status: "failed", reason: "crashed" }).success).toBe(false);
    expect(platformHostLoginStatusDtoSchema.safeParse({ status: "pending" }).success).toBe(false);
    // Anything else the server might attach (a path, a cookie) is not part of the shape.
    expect(Object.keys(platformHostLoginStatusDtoSchema.shape).sort()).toEqual(["reason", "status"]);
  });
});
