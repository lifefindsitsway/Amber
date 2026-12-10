/**
 * Semantic versions of Amber releases, compared by semver precedence: the core numbers first,
 * then a pre-release ranks below its release, its dot-separated identifiers compared one by one
 * (numeric ones numerically and below alphanumeric ones, a shorter list below a longer one with
 * the same start). Build metadata is ignored. This is the order the desktop updater uses to
 * decide whether the feed announces a newer version, so both run modes agree.
 */

export interface ReleaseVersion {
  major: number;
  minor: number;
  patch: number;
  /** Pre-release identifiers; empty for a release. */
  prerelease: readonly string[];
}

/** Long enough for any real version, short enough that a hostile feed cannot make parsing costly. */
const MAX_VERSION_LENGTH = 64;
const NUMERIC = /^(?:0|[1-9]\d*)$/u;
const IDENTIFIER = /^[0-9A-Za-z-]+$/u;
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/u;

/** A version as `MAJOR.MINOR.PATCH[-pre][+build]`, with an optional leading `v`; undefined when it is not one. */
export function parseReleaseVersion(text: string): ReleaseVersion | undefined {
  if (text.length > MAX_VERSION_LENGTH) return undefined;
  const match = VERSION.exec(text.startsWith("v") ? text.slice(1) : text);
  if (match === null) return undefined;
  const [, major, minor, patch, pre, build] = match;
  const prerelease = pre === undefined ? [] : pre.split(".");
  // Numeric pre-release identifiers carry no leading zeros; every identifier is non-empty.
  if (prerelease.some((part) => !IDENTIFIER.test(part) || (/^\d+$/u.test(part) && !NUMERIC.test(part)))) return undefined;
  if (build !== undefined && build.split(".").some((part) => !IDENTIFIER.test(part))) return undefined;
  const numbers = [major, minor, patch].map(Number);
  if (numbers.some((value) => !Number.isSafeInteger(value))) return undefined;
  return { major: numbers[0] as number, minor: numbers[1] as number, patch: numbers[2] as number, prerelease };
}

function compareIdentifiers(a: string, b: string): number {
  const aNumeric = NUMERIC.test(a);
  const bNumeric = NUMERIC.test(b);
  if (aNumeric && bNumeric) return Math.sign(Number(a) - Number(b));
  if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Negative when `a` precedes `b`, positive when it follows, zero when they rank the same. */
export function compareReleaseVersions(a: ReleaseVersion, b: ReleaseVersion): number {
  const core = Math.sign(a.major - b.major) || Math.sign(a.minor - b.minor) || Math.sign(a.patch - b.patch);
  if (core !== 0) return core;
  if (a.prerelease.length === 0) return b.prerelease.length === 0 ? 0 : 1;
  if (b.prerelease.length === 0) return -1;
  const shared = Math.min(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < shared; index++) {
    const order = compareIdentifiers(a.prerelease[index] as string, b.prerelease[index] as string);
    if (order !== 0) return order;
  }
  return Math.sign(a.prerelease.length - b.prerelease.length);
}
