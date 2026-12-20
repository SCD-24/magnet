export const SECRET_MAX_PATH_PREFIXES = 8;

export const FOLDED_HOSTS = ['github.com', 'api.github.com', 'uploads.github.com'] as const;

const asciiLower = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

const SEGMENT_RE = /^[A-Za-z0-9._~-]+$/;
const DOT_SEGMENTS = ['.', '..'];
const SEPARATOR = '/';

export type PrefixResult = { ok: true; prefix: string } | { ok: false; reason: string };

const isFoldedHost = (host: string): boolean =>
  (FOLDED_HOSTS as readonly string[]).includes(asciiLower(host));

function segmentProblem(segment: string): string | null {
  if (segment === '') return 'must not contain an empty segment';
  if (DOT_SEGMENTS.includes(segment)) return 'must not contain a dot segment';
  if (segment.includes('%')) return 'must not contain percent-encoding';
  return SEGMENT_RE.test(segment) ? null : 'segments may only use A-Z a-z 0-9 . _ ~ -';
}

export function normalizePrefix(raw: string, host: string): PrefixResult {
  if (!raw.startsWith(SEPARATOR)) return { ok: false, reason: 'must start with /' };
  const body = raw.endsWith(SEPARATOR) ? raw.slice(0, -1) : raw;
  if (body === '') return { ok: false, reason: 'must name at least one segment' };
  for (const segment of body.slice(1).split(SEPARATOR)) {
    const problem = segmentProblem(segment);
    if (problem !== null) return { ok: false, reason: problem };
  }
  return { ok: true, prefix: isFoldedHost(host) ? asciiLower(body) : body };
}

export type RoutingFields = {
  pathPrefixes: readonly string[];
  agentIds: readonly string[];
  unscopedDefault: boolean;
};

const DEFAULT_KEY = '';

function routingKeys(r: RoutingFields): Set<string> {
  const keys = new Set(r.pathPrefixes);
  if (r.pathPrefixes.length === 0 || r.unscopedDefault) keys.add(DEFAULT_KEY);
  return keys;
}

export function routingConflict(a: RoutingFields, b: RoutingFields): boolean {
  const keys = routingKeys(b);
  if (![...routingKeys(a)].some((key) => keys.has(key))) return false;
  return a.agentIds.some((id) => b.agentIds.includes(id));
}

export type RouteCandidate = {
  handle: string;
  prefixes: readonly string[];
  agents: readonly string[];
  unscopedDefault: boolean;
};

export type RouteTier = 'prefix' | 'agent_default' | 'none';

export type RouteChoice = { handle: string | null; tier: RouteTier };

export function pathSegments(path: string, host: string): string[] | null {
  const out: string[] = [];
  for (const raw of path.split(SEPARATOR)) {
    if (raw === '') continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (DOT_SEGMENTS.includes(decoded)) return null;
    out.push(isFoldedHost(host) ? asciiLower(decoded) : decoded);
  }
  return out;
}

const prefixSegments = (prefix: string): string[] =>
  prefix.split(SEPARATOR).filter((s) => s !== '');

function longestMatch(r: RouteCandidate, segments: readonly string[]): number {
  let best = -1;
  for (const prefix of r.prefixes) {
    const parts = prefixSegments(prefix);
    const hit = parts.length <= segments.length && parts.every((p, i) => p === segments[i]);
    if (hit && parts.length > best) best = parts.length;
  }
  return best;
}

const NONE: RouteChoice = { handle: null, tier: 'none' };

function selectByPrefix(
  eligible: readonly RouteCandidate[],
  segments: readonly string[],
): RouteChoice | null {
  const scored = eligible.map((r) => ({ r, len: longestMatch(r, segments) }));
  const top = Math.max(-1, ...scored.map((s) => s.len));
  const winner = top < 0 ? undefined : scored.find((s) => s.len === top);
  return winner ? { handle: winner.r.handle, tier: 'prefix' } : null;
}

function selectDefault(eligible: readonly RouteCandidate[]): RouteChoice {
  const fallback = eligible.find((r) => r.prefixes.length === 0 || r.unscopedDefault);
  return fallback ? { handle: fallback.handle, tier: 'agent_default' } : NONE;
}

export function routeEligible(agents: readonly string[], agent: string | null): boolean {
  return agent !== null && agents.includes(agent);
}

export function selectRoute(
  routes: readonly RouteCandidate[],
  host: string,
  agent: string | null,
  path: string,
): RouteChoice {
  const eligible = routes.filter((r) => routeEligible(r.agents, agent));
  const segments = pathSegments(path, host);
  const byPrefix = segments === null ? null : selectByPrefix(eligible, segments);
  return byPrefix ?? selectDefault(eligible);
}
