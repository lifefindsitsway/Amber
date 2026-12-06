import { describe, expect, it } from "vitest";
import { localFileRequestSchema } from "../../../src/shared/dto/local-media.ts";

const grant = { path: "/data/talk.mp4", purpose: "local_file", expiresAt: 1, sig: "s" };

describe("localFileRequestSchema", () => {
  it("refuses a transcript source in the settings: only a link reaches a platform's subtitles", () => {
    const body = (settings: Record<string, unknown>) => ({ path: "/data/talk.mp4", grant, settings: { autoProofread: true, ...settings } });
    expect(localFileRequestSchema.safeParse(body({})).success).toBe(true);
    expect(localFileRequestSchema.safeParse(body({ transcriptSource: "asr" })).success).toBe(false);
    expect(localFileRequestSchema.safeParse(body({ transcriptSource: "platform" })).success).toBe(false);
  });
});
