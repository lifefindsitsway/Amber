import { describe, expect, it } from "vitest";
import { collectionItemAddRequestSchema } from "../../../src/shared/dto/collection.ts";

describe("collectionItemAddRequestSchema", () => {
  it("refuses a transcript source in the settings of a link added to a collection", () => {
    const body = (settings: Record<string, unknown>) => ({ url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", settings: { autoProofread: true, ...settings } });
    expect(collectionItemAddRequestSchema.safeParse(body({})).success).toBe(true);
    expect(collectionItemAddRequestSchema.safeParse(body({ transcriptSource: "asr" })).success).toBe(false);
  });
});
