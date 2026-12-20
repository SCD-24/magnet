export type Skew = 'none' | 'web_older' | 'server_older';

export interface BuildInfo {
  version?: string | null;
  builtAt?: string | null;
}

const UNKNOWN = 'unknown';

function known(value: string | null | undefined): value is string {
  return value !== undefined && value !== null && value !== '' && value !== UNKNOWN;
}

function builtTime(build: BuildInfo): number | null {
  if (!known(build.builtAt)) return null;
  const time = Date.parse(build.builtAt);
  return Number.isNaN(time) ? null : time;
}

export function compareBuilds(web: BuildInfo, server: BuildInfo | undefined): Skew {
  if (server === undefined || !known(web.version) || !known(server.version)) return 'none';
  if (web.version === server.version) return 'none';
  const webTime = builtTime(web);
  const serverTime = builtTime(server);
  if (webTime === null || serverTime === null) return 'server_older';
  return webTime < serverTime ? 'web_older' : 'server_older';
}
