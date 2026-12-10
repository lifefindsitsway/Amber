import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openForRead } from "../../../../src/server/adapters/file-store/open-file.ts";
import type { OpenedFile } from "../../../../src/server/ports/file-store.ts";
import { tempDataDir } from "../../../tools/sqlite.ts";

async function readAll(source: AsyncIterable<Uint8Array>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of source) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString();
}

describe("openForRead", () => {
  it("answers null for nothing or a directory at the path", async () => {
    const dir = tempDataDir();
    mkdirSync(join(dir, "sub"));
    expect(await openForRead(join(dir, "absent"))).toBeNull();
    expect(await openForRead(join(dir, "sub"))).toBeNull();
  });

  it("keeps reading the opened version when the path is replaced, by size and content", async () => {
    const dir = tempDataDir();
    const path = join(dir, "a.mp4");
    writeFileSync(path, "version one");
    const whole = (await openForRead(path)) as OpenedFile;
    const part = (await openForRead(path)) as OpenedFile;
    renameSync(path, join(dir, "a.old"));
    writeFileSync(path, "the second and longer version");
    expect(whole.sizeBytes).toBe("version one".length);
    expect(await readAll(whole.read())).toBe("version one");
    expect(await readAll(part.read({ start: 8, end: 10 }))).toBe("one");
    await whole.close();
    await part.close();
  });

  it("closes without being read, reads only once, and closing twice is harmless", async () => {
    const dir = tempDataDir();
    const path = join(dir, "b.mp4");
    writeFileSync(path, "bytes");
    const unread = (await openForRead(path)) as OpenedFile;
    await unread.close();
    await unread.close();
    expect(() => unread.read()).toThrow(TypeError);
    const once = (await openForRead(path)) as OpenedFile;
    expect(await readAll(once.read())).toBe("bytes");
    expect(() => once.read()).toThrow(TypeError);
    await once.close();
  });
});
