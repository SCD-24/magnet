import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  FOLDED_HOSTS,
  normalizePrefix,
  routeEligible,
  routingConflict,
  selectRoute,
  type RouteCandidate,
  type RouteTier,
} from './secret-routing.js';

type Vector = {
  name: string;
  host: string;
  routes: RouteCandidate[];
  agent: string | null;
  path: string;
  expected: { handle: string | null; tier: RouteTier };
};

const readJson = (file: string): unknown =>
  JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8'));
const vectors = readJson('./secret-routing.vectors.json') as Vector[];

describe('normalizePrefix', () => {
  it('strips one trailing slash and keeps case on other hosts', () => {
    expect(normalizePrefix('/Repos/X/', 'example.com')).toEqual({ ok: true, prefix: '/Repos/X' });
  });

  it.each(FOLDED_HOSTS)('lower-cases for %s', (host) => {
    expect(normalizePrefix('/Repos/SCD-24', host)).toEqual({ ok: true, prefix: '/repos/scd-24' });
  });

  it.each([
    ['percent sign', '/repos/a%2Fb'],
    ['dot segment', '/repos/./x'],
    ['dot-dot segment', '/repos/../x'],
    ['empty segment', '/repos//x'],
    ['missing leading slash', 'repos/x'],
    ['root only', '/'],
    ['empty string', ''],
    ['space', '/repos/a b'],
    ['query', '/repos?x=1'],
  ])('rejects %s', (_label, raw) => {
    expect(normalizePrefix(raw, 'example.com').ok).toBe(false);
  });
});

describe('routingConflict', () => {
  const route = (r: Partial<Parameters<typeof routingConflict>[0]>) => ({
    pathPrefixes: [],
    agentIds: [],
    unscopedDefault: false,
    ...r,
  });

  it('conflicts on a shared default key between all-agent secrets', () => {
    expect(routingConflict(route({}), route({}))).toBe(true);
  });

  it('does not conflict when prefixes differ', () => {
    const a = route({ pathPrefixes: ['/a'] });
    expect(routingConflict(a, route({ pathPrefixes: ['/b'] }))).toBe(false);
  });

  it('conflicts when a prefixed secret also claims the default', () => {
    const a = route({ pathPrefixes: ['/a'], unscopedDefault: true });
    expect(routingConflict(a, route({}))).toBe(true);
  });

  it('does not conflict across disjoint agent lists', () => {
    const a = route({ agentIds: ['x'] });
    expect(routingConflict(a, route({ agentIds: ['y'] }))).toBe(false);
  });

  it('conflicts across overlapping agent lists', () => {
    const a = route({ agentIds: ['x', 'y'] });
    expect(routingConflict(a, route({ agentIds: ['y'] }))).toBe(true);
  });

  it('does not conflict when one is attached and one is all-agents', () => {
    expect(routingConflict(route({ agentIds: ['x'] }), route({}))).toBe(false);
  });
});

describe('secret-routing.vectors.json', () => {
  it('has unique names and canonical prefixes', () => {
    expect(new Set(vectors.map((v) => v.name)).size).toBe(vectors.length);
    for (const v of vectors) {
      for (const p of v.routes.flatMap((r) => r.prefixes)) {
        expect(normalizePrefix(p, v.host), v.name).toEqual({ ok: true, prefix: p });
      }
    }
  });

  it.each(vectors.map((v) => [v.name, v] as const))('%s', (_name, v) => {
    const got = selectRoute(v.routes, v.host, v.agent, v.path);
    expect(got).toEqual(v.expected);
  });
});

describe('host-index.fixture.json', () => {
  const fixture = readJson('./host-index.fixture.json') as {
    legacy: { handle: string };
    routed: { handle?: string; routes: Record<string, unknown>[] };
  };

  it('has the legacy and routed shapes', () => {
    expect(Object.keys(fixture.legacy)).toEqual(['handle']);
    for (const r of fixture.routed.routes) {
      expect(Object.keys(r).sort()).toEqual(
        [
          ...['agents', 'ask_each_time', 'handle', 'prefixes'],
          ...['respect_existing_auth', 'unscoped_default'],
        ].sort(),
      );
    }
  });
});

describe('routeEligible', () => {
  it('passes an all-agents route for any caller, including none', () => {
    expect(routeEligible([], 'a1')).toBe(true);
    expect(routeEligible([], null)).toBe(true);
  });

  it('passes an attached route only for a listed agent', () => {
    expect(routeEligible(['a1', 'a2'], 'a2')).toBe(true);
    expect(routeEligible(['a1'], 'a2')).toBe(false);
    expect(routeEligible(['a1'], null)).toBe(false);
  });
});
