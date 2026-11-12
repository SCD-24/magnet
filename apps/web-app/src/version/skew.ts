/** Which side of a web/server version mismatch is the older build; 'none' when there is no known mismatch. */
export type Skew = 'none' | 'web_older' | 'server_older';

/** A build's version and build time; null, absent, empty or `unknown` mean no value. */
export interface BuildInfo {
  version?: string | null;
  builtAt?: string | null;
}

/** Placeholder a build reports when it has no version. */
const UNKNOWN = 'unknown';

function known(value: string | null | undefined): value is string {
  return value !== undefined && value !== null && value !== '' && value !== UNKNOWN;
}

/** Milliseconds since the epoch for a build time, or null when it is missing or unparseable. */
function builtTime(build: BuildInfo): number | null {
  if (!known(build.builtAt)) return null;
  const time = Date.parse(build.builtAt);
  return Number.isNaN(time) ? null : time;
}

/**
 * Compares the web app's build with the server's (string equality of versions, no semver).
 * @param web - this web build, from the build-time env.
 * @param server - the server's build from GET /v1/me, or undefined when it sent none.
 * @returns 'none' when either version is unknown or they are equal; otherwise the side with the
 *   earlier builtAt is older, and the server counts as older when either builtAt is unknown.
 */
export function compareBuilds(web: BuildInfo, server: BuildInfo | undefined): Skew {
  if (server === undefined || !known(web.version) || !known(server.version)) return 'none';
  if (web.version === server.version) return 'none';
  const webTime = builtTime(web);
  const serverTime = builtTime(server);
  if (webTime === null || serverTime === null) return 'server_older';
  return webTime < serverTime ? 'web_older' : 'server_older';
}
