import type { UpdateCheckDto } from "../../shared/dto/system.ts";
import { amberError } from "../domain/errors.ts";
import { compareReleaseVersions, parseReleaseVersion } from "../domain/release-version.ts";
import type { RequestPrincipal } from "../domain/user.ts";
import type { UpdateFeed } from "../ports/update-feed.ts";
import { requireAdmin } from "./admin.ts";

/**
 * "Check for updates" of a server instance: reads the release feed the desktop client checks
 * and tells whether it announces a version newer than the running one. Only the administrator
 * asks; nothing is downloaded or installed.
 */
export class UpdateCheckService {
  private readonly feed: UpdateFeed;
  private readonly version: string;

  constructor(options: { feed: UpdateFeed; version: string }) {
    this.feed = options.feed;
    this.version = options.version;
  }

  async check(principal: RequestPrincipal, signal?: AbortSignal): Promise<UpdateCheckDto> {
    requireAdmin(principal);
    const current = parseReleaseVersion(this.version);
    if (current === undefined) {
      throw amberError("internal", "the running version is not a semantic version");
    }
    const release = await this.feed.latest(signal);
    const published = parseReleaseVersion(release.version);
    if (published === undefined || compareReleaseVersions(published, current) <= 0) {
      return { currentVersion: this.version };
    }
    return {
      currentVersion: this.version,
      latest: { version: release.version, ...(release.pubDate === undefined ? {} : { pubDate: release.pubDate }), notes: release.notes },
    };
  }
}
