/**
 * Path-prefix routing of secrets on one host. The egress proxy (Rust) implements the same
 * selection from `secret-routing.vectors.json`, so that file is the contract for {@link selectRoute}.
 */

/** Most path prefixes one secret may carry. */
export const SECRET_MAX_PATH_PREFIXES = 8;

/** Hosts whose paths are ASCII-case-insensitive: prefixes and request paths have ASCII letters lower-cased for them. */
export const FOLDED_HOSTS = ['github.com', 'api.github.com', 'uploads.github.com'] as const;

/** Lower-cases ASCII letters only; non-ASCII (e.g. U+212A KELVIN SIGN) is left as is. */
const asciiLower = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

const SEGMENT_RE = /^[A-Za-z0-9._~-]+$/;
const DOT_SEGMENTS = ['.', '..'];
const SEPARATOR = '/';

/** Outcome of {@link normalizePrefix}: the canonical prefix, or why the input was refused. */
export type PrefixResult = { ok: true; prefix: string } | { ok: false; reason: string };

const isFoldedHost = (host: string): boolean =>
  (FOLDED_HOSTS as readonly string[]).includes(asciiLower(host));

/** The first problem with one prefix segment, or null when it is valid. */
function segmentProblem(segment: string): string | null {
  if (segment === '') return 'must not contain an empty segment';
  if (DOT_SEGMENTS.includes(segment)) return 'must not contain a dot segment';
  if (segment.includes('%')) return 'must not contain percent-encoding';
  return SEGMENT_RE.test(segment) ? null : 'segments may only use A-Z a-z 0-9 . _ ~ -';
}

/**
 * Canonical form of a path prefix: leading `/`, no trailing `/`, whole segments of
 * `[A-Za-z0-9._~-]`, no dot segments, no `%`, lower-cased for the folded hosts.
 * One trailing `/` is accepted and removed.
 */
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

/** The routing fields of a secret. An empty `agentIds` means all agents. */
export type RoutingFields = {
  pathPrefixes: readonly string[];
  agentIds: readonly string[];
  unscopedDefault: boolean;
};

const DEFAULT_KEY = '';

/** The keys a secret competes for: its prefixes, plus the default when it has no prefix or is unscopedDefault. */
function routingKeys(r: RoutingFields): Set<string> {
  const keys = new Set(r.pathPrefixes);
  if (r.pathPrefixes.length === 0 || r.unscopedDefault) keys.add(DEFAULT_KEY);
  return keys;
}

/** True when the two secrets could both be picked for the same request: a shared key and a shared agent. */
export function routingConflict(a: RoutingFields, b: RoutingFields): boolean {
  const keys = routingKeys(b);
  if (![...routingKeys(a)].some((key) => keys.has(key))) return false;
  if (a.agentIds.length === 0 && b.agentIds.length === 0) return true;
  return a.agentIds.some((id) => b.agentIds.includes(id));
}

/** One secret as the selector sees it. `agents` empty means all agents. */
export type RouteCandidate = {
  handle: string;
  prefixes: readonly string[];
  agents: readonly string[];
  unscopedDefault: boolean;
};

/** Which rule picked the secret. */
export type RouteTier = 'prefix' | 'agent_default' | 'host_default' | 'none';

/** The selector result. `handle` is null exactly when `tier` is `none`. */
export type RouteChoice = { handle: string | null; tier: RouteTier };

/**
 * Path segments as matched: split on literal `/`, empty segments dropped, each percent-decoded
 * once (an encoded `/` or `\` stays inside its segment), folded hosts lower-cased.
 * Null when a decoded segment is `.` or `..` or the encoding is malformed: no prefix may match then.
 */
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

/** Number of segments of the longest prefix of `r` that whole-segment matches `segments`, or -1. */
function longestMatch(r: RouteCandidate, segments: readonly string[]): number {
  let best = -1;
  for (const prefix of r.prefixes) {
    const parts = prefixSegments(prefix);
    const hit = parts.length <= segments.length && parts.every((p, i) => p === segments[i]);
    if (hit && parts.length > best) best = parts.length;
  }
  return best;
}

/** Of the candidates, the agent-attached one if any, else the first. */
function preferAttached<T extends { r: RouteCandidate }>(items: T[]): T | undefined {
  return items.find((i) => i.r.agents.length > 0) ?? items[0];
}

const NONE: RouteChoice = { handle: null, tier: 'none' };

/** The longest-prefix winner among the eligible routes, or null. */
function selectByPrefix(
  eligible: readonly RouteCandidate[],
  segments: readonly string[],
): RouteChoice | null {
  const scored = eligible.map((r) => ({ r, len: longestMatch(r, segments) }));
  const top = Math.max(-1, ...scored.map((s) => s.len));
  const winner = top < 0 ? undefined : preferAttached(scored.filter((s) => s.len === top));
  return winner ? { handle: winner.r.handle, tier: 'prefix' } : null;
}

/** The default route among the eligible routes, or none. */
function selectDefault(eligible: readonly RouteCandidate[]): RouteChoice {
  const defaults = eligible
    .filter((r) => r.prefixes.length === 0 || r.unscopedDefault)
    .map((r) => ({ r }));
  const fallback = preferAttached(defaults);
  if (!fallback) return NONE;
  const tier = fallback.r.agents.length > 0 ? 'agent_default' : 'host_default';
  return { handle: fallback.r.handle, tier };
}

/**
 * The agent gate of route selection: an all-agents route (`agents` empty) or one attached to
 * `agent`. A null agent (system or unknown caller) only passes all-agents routes. Mirrors
 * `eligible` in `services/egress-proxy/src/vm/route_select.rs`; the secret list uses it too.
 */
export function routeEligible(agents: readonly string[], agent: string | null): boolean {
  return agents.length === 0 || (agent !== null && agents.includes(agent));
}

/** Pick the secret for one request. See `secret-routing.vectors.json` for the rules by example. */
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
