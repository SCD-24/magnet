import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const read = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

const code = (rel: string): string =>
  read(rel)
    .split('\n')
    .filter((l) => !l.trim().startsWith('#'))
    .join('\n');

function grants(rel: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const re = /path\s+"([^"]+)"\s*\{\s*capabilities\s*=\s*\[([^\]]*)\]\s*\}/g;
  for (const m of code(rel).matchAll(re)) {
    out[m[1] ?? ''] = (m[2] ?? '').split(',').map((c) => c.trim().replace(/"/g, ''));
  }
  expect(code(rel).match(/path\s+"/g)?.length, rel).toBe(Object.keys(out).length);
  return out;
}

function matches(pattern: string, path: string): boolean {
  const glob = pattern.endsWith('*');
  const body = glob ? pattern.slice(0, -1) : pattern;
  const re = body
    .split('/')
    .map((s) => (s === '+' ? '[^/]+' : s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('/');
  return new RegExp(`^${re}${glob ? '.*' : '$'}$`).test(path);
}

const can = (g: Record<string, string[]>, cap: string, path: string): boolean =>
  Object.entries(g).some(([p, caps]) => caps.includes(cap) && matches(p, path));

const ERASURE = './vault/erasure-worker.hcl';
const SERVICES = ['egress-proxy', 'model-gateway', 'oauth-broker'];
const WRITES = ['create', 'update', 'patch'];

const FAMILIES = [
  { dir: 'llm', owner: 'model-gateway', sample: 'llm/anthropic' },
  { dir: 'llm-pending', owner: 'model-gateway', sample: 'llm-pending/anthropic' },
  { dir: 'creds', owner: 'model-gateway', sample: 'creds/web-search' },
  { dir: 'creds', owner: 'model-gateway', sample: 'creds/user.github' },
  { dir: 'creds', owner: 'oauth-broker', sample: 'creds/conn.01ABC' },
  { dir: 'hosts', owner: 'model-gateway', sample: 'hosts/api.example.com' },
  { dir: 'oauth', owner: 'oauth-broker', sample: 'oauth/conn.01ABC' },
] as const;

describe('erasure worker Vault policy', () => {
  const g = grants(ERASURE);

  it('only lists and deletes, only on metadata of users/<uid>/ (no data/ path, no read, no write)', () => {
    expect(Object.keys(g).length).toBeGreaterThan(0);
    for (const [p, caps] of Object.entries(g)) {
      expect(p).toMatch(/^secret\/metadata\/users\/\+\//);
      expect(p).not.toMatch(/(^|\/)(data|sys|auth)\//);
      for (const cap of caps) expect(['list', 'delete']).toContain(cap);
    }
    expect(code(ERASURE)).not.toMatch(
      /sudo|root|"read"|"create"|"update"|"patch"|"deny"|"subscribe"/,
    );
  });

  it('may list users/<uid>/ and every folder below it, but not users/ itself', () => {
    expect(can(g, 'list', 'secret/metadata/users/u1/')).toBe(true);
    expect(can(g, 'list', 'secret/metadata/users/u1/creds/')).toBe(true);
    expect(can(g, 'list', 'secret/metadata/users/')).toBe(false);
    expect(can(g, 'list', 'secret/metadata/')).toBe(false);
  });

  it.each(FAMILIES)('may delete the metadata of $sample (all versions) and cannot read it', (f) => {
    expect(can(g, 'delete', `secret/metadata/users/u1/${f.sample}`)).toBe(true);
    for (const kind of ['data', 'metadata']) {
      expect(can(g, 'read', `secret/${kind}/users/u1/${f.sample}`)).toBe(false);
      expect(can(g, 'create', `secret/${kind}/users/u1/${f.sample}`)).toBe(false);
      expect(can(g, 'update', `secret/${kind}/users/u1/${f.sample}`)).toBe(false);
    }
    expect(can(g, 'delete', `secret/data/users/u1/${f.sample}`)).toBe(false);
  });

  it('reaches nothing outside users/', () => {
    expect(can(g, 'delete', 'secret/metadata/other/u1/x')).toBe(false);
    expect(can(g, 'delete', 'secret/metadata/users')).toBe(false);
  });

  it('is not shipped or wired yet: not in the Helm policies, not a service token policy', () => {
    for (const s of SERVICES) {
      expect(Object.keys(grants(`./vault/policies/${s}.hcl`))).not.toContain(
        'secret/metadata/users/+/*',
      );
    }
    expect(read('./vault/init.sh')).not.toContain('erasure-worker');
  });
});

describe('secrets inventory', () => {
  const doc = read('../docs/architecture/account-erasure.md');

  it('covers every key family a service policy can write', () => {
    const written = new Set<string>();
    for (const s of SERVICES) {
      for (const [p, caps] of Object.entries(grants(`./vault/policies/${s}.hcl`))) {
        if (!/^secret\/(data|metadata)\/users\//.test(p) || !caps.some((c) => WRITES.includes(c)))
          continue;
        const m = /^secret\/data\/users\/\+\/([^/*+]+)\//.exec(p);
        expect(m, `${s}: ${p} [${caps}] is not a users/+/<dir>/ grant`).not.toBeNull();
        written.add(m?.[1] ?? '');
      }
    }
    expect([...written].sort()).toEqual([...new Set(FAMILIES.map((f) => f.dir))].sort());
  });

  it('rejects write grants the family list would skip (guard of the guard)', () => {
    const skipped = [
      'secret/data/users/*',
      'secret/data/users/+/*',
      'secret/data/users/+/profile',
      'secret/data/users/+/+/x',
      'secret/metadata/users/+/notes/*',
    ];
    for (const p of skipped) {
      expect(/^secret\/data\/users\/\+\/([^/*+]+)\//.test(p), p).toBe(false);
    }
  });

  it('is in the doc: every family and owner has a row', () => {
    expect(doc).toContain('## Secrets inventory');
    for (const f of FAMILIES) {
      expect(doc, f.sample).toContain(`users/<uid>/${f.sample.replace(/\/.*$/, '')}/`);
    }
    for (const needle of [
      'runtime.user_secret',
      'tools.oauth_connection',
      'tools.mcp_server',
      'policy.execution_token',
      'magnet-erasure-worker',
    ]) {
      expect(doc, needle).toContain(needle);
    }
  });
});
