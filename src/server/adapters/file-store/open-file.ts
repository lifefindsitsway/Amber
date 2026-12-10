import { open } from "node:fs/promises";
import type { OpenedFile } from "../../ports/file-store.ts";
import { isNotFound } from "./atomic-write.ts";

/**
 * Opens `path` read-only and takes the size from the handle. On Windows libuv opens files
 * with delete sharing, so the file can still be renamed or removed while it is open — the
 * open handle keeps reading the bytes it was opened on.
 */
export async function openForRead(path: string): Promise<OpenedFile | null> {
  let handle;
  try {
    handle = await open(path, "r");
  } catch (error) {
    if (isNotFound(error) || (error as NodeJS.ErrnoException | undefined)?.code === "EISDIR") {
      return null;
    }
    throw error;
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      await handle.close();
      return null;
    }
    let closed = false;
    let stream: ReturnType<typeof handle.createReadStream> | undefined;
    return {
      sizeBytes: stats.size,
      read: (range) => {
        if (closed || stream !== undefined) {
          throw new TypeError("the file is closed or already being read");
        }
        // The stream owns the handle from here: it closes it when it ends or is destroyed.
        stream = handle.createReadStream({ autoClose: true, ...(range === undefined ? {} : { start: range.start, ...(range.end === undefined ? {} : { end: range.end }) }) });
        return stream;
      },
      close: async () => {
        if (closed) {
          return;
        }
        closed = true;
        if (stream === undefined) {
          await handle.close();
        } else {
          // A stream never consumed would otherwise keep the handle until garbage collection.
          stream.destroy();
        }
      },
    };
  } catch (error) {
    await handle.close();
    throw error;
  }
}
