/** The release the update feed currently announces, as Amber reads it. */
export interface PublishedRelease {
  /** The version as published; a valid semantic version. */
  version: string;
  /** When the release was published, Unix ms; absent when the feed does not say. */
  pubDate?: number;
  /** The release notes as plain text; empty when the feed has none. */
  notes: string;
}

/**
 * The update feed the desktop client checks, read by the server for its own "check for
 * updates". Only the version, the date and the notes leave the adapter: download URLs and
 * signatures are of no use to a server that is upgraded by hand. Rejects with a
 * `source_unreachable` AmberError when the feed cannot be read or does not hold a usable
 * manifest; refusals of the outbound network policy and proxy failures pass through as raised.
 */
export interface UpdateFeed {
  latest(signal?: AbortSignal): Promise<PublishedRelease>;
}
