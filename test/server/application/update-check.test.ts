import { describe, expect, it } from "vitest";
import { UpdateCheckService } from "../../../src/server/application/update-check.ts";
import { amberError, isAmberError } from "../../../src/server/domain/errors.ts";
import type { RequestPrincipal } from "../../../src/server/domain/user.ts";
import type { PublishedRelease, UpdateFeed } from "../../../src/server/ports/update-feed.ts";

const ADMIN: RequestPrincipal = { userId: "local", role: "admin", mode: "server", mustChangePassword: false };
const MEMBER: RequestPrincipal = { userId: "bob", role: "user", mode: "server", mustChangePassword: false };

function feedOf(answer: PublishedRelease | Error): UpdateFeed & { calls: number } {
  const feed = {
    calls: 0,
    async latest(): Promise<PublishedRelease> {
      feed.calls++;
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
  return feed;
}

describe("UpdateCheckService", () => {
  it("offers a newer release with its date and notes", async () => {
    const service = new UpdateCheckService({ feed: feedOf({ version: "0.9.3", pubDate: 1_700_000_000_000, notes: "说明" }), version: "0.9.2" });
    expect(await service.check(ADMIN)).toEqual({ currentVersion: "0.9.2", latest: { version: "0.9.3", pubDate: 1_700_000_000_000, notes: "说明" } });
  });

  it("offers nothing when the feed announces the running version or an older one", async () => {
    for (const published of ["0.9.2", "0.9.1", "0.9.2-rc.1"]) {
      const service = new UpdateCheckService({ feed: feedOf({ version: published, notes: "" }), version: "0.9.2" });
      expect(await service.check(ADMIN), published).toEqual({ currentVersion: "0.9.2" });
    }
  });

  it("offers the release to a pre-release of the same version", async () => {
    const service = new UpdateCheckService({ feed: feedOf({ version: "0.9.3", notes: "" }), version: "0.9.3-rc.1" });
    expect((await service.check(ADMIN)).latest?.version).toBe("0.9.3");
  });

  it("refuses a non-administrator before reading the feed", async () => {
    const feed = feedOf({ version: "9.9.9", notes: "" });
    const service = new UpdateCheckService({ feed, version: "0.9.2" });
    await expect(service.check(MEMBER)).rejects.toSatisfy((error: unknown) => isAmberError(error) && error.appError.class === "forbidden");
    expect(feed.calls).toBe(0);
  });

  it("passes the feed's failure on", async () => {
    const service = new UpdateCheckService({ feed: feedOf(amberError("source_unreachable", "down")), version: "0.9.2" });
    await expect(service.check(ADMIN)).rejects.toSatisfy((error: unknown) => isAmberError(error) && error.appError.class === "source_unreachable");
  });
});
