/* eslint-disable max-lines -- the dev:all service-env tests share one fixture (manifest, .env builders) */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  OPTIONAL_ENV_KEYS,
  formatEnvReport,
  interpolate,
  parseEnv,
  validateEnv,
} from '../scripts/dev-all-env.mjs';
import { buildServiceList } from '../scripts/dev-all-services.mjs';

interface Service {
  name: string;
  build?: { args?: Record<string, string> };
  compose?: { env?: Record<string, string> };
  [key: string]: unknown;
}

const read = (relative: string): string =>
  readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

const manifest = parse(read('../deploy/services.yaml')) as { services: Service[] };
const exampleText = read('../.env.example');
const exampleKeys = Object.keys(parseEnv(exampleText));
const composeDir = '/repo/deploy/compose';
const defaultTlsBase = resolve(composeDir, '../../infra/tls/dev-all');

const filled = (): Record<string, string> =>
  Object.fromEntries(exampleKeys.map((key) => [key, `${key.toLowerCase()}-value`]));

/** Filled .env minus the keys that would override localized values or TLS/port defaults. */
const localDotenv = (extra: Record<string, string> = {}): Record<string, string> => {
  const dotenv = filled();
  for (const key of ['REGISTRY_URL', 'TEMPORAL_ADDRESS', 'VAULT_ADDR', 'MAGNET_TLS_DIR']) {
    delete dotenv[key];
  }
  delete dotenv.POSTGRES_PORT;
  return { ...dotenv, ...extra };
};

const build = (dotenv: Record<string, string>) =>
  buildServiceList(manifest, dotenv, { composeDir });

const forService = (name: string, dotenv = localDotenv()) => {
  const found = build(dotenv).find((spec) => spec.name === name);
  if (found === undefined) throw new Error(`no spec for ${name}`);
  return found;
};

describe('parseEnv', () => {
  it('ignores comments and blank lines and strips export', () => {
    const text = '# comment\n\nA=1\n   \n  # indented\nexport B=2\nexport  C=3\n';
    expect(parseEnv(text)).toEqual({ A: '1', B: '2', C: '3' });
  });

  it('unwraps matching quotes and keeps # inside them', () => {
    const text = 'A="x y"\nB=\'z # not a comment\'\nC="a # b"\n';
    expect(parseEnv(text)).toEqual({ A: 'x y', B: 'z # not a comment', C: 'a # b' });
  });

  it('strips an inline " # comment" on unquoted values only', () => {
    expect(parseEnv('A=val # comment\nB=val#hash\nC=# all comment')).toEqual({
      A: 'val',
      B: 'val#hash',
      C: '',
    });
  });

  it('keeps empty values and "=" inside values, handles CRLF, later duplicates win', () => {
    expect(parseEnv('KEY=\nURL=a=b=c\r\nKEY=2\r\n=oops\nnot an assignment')).toEqual({
      KEY: '2',
      URL: 'a=b=c',
    });
  });
});

describe('validateEnv', () => {
  const example = 'A=\nB=\nC=\nD=\n';

  it('is ok when every key is filled', () => {
    expect(validateEnv(example, 'A=1\nB=2\nC=3\nD=4')).toEqual({ missing: [], empty: [] });
  });

  it('reports a missing key', () => {
    expect(validateEnv(example, 'A=1\nB=2\nD=4')).toEqual({ missing: ['C'], empty: [] });
  });

  it('reports empty and whitespace-only keys', () => {
    expect(validateEnv(example, 'A=\nB="  "\nC=3\nD=4')).toEqual({
      missing: [],
      empty: ['A', 'B'],
    });
  });

  it('lists both kinds in .env.example order', () => {
    expect(validateEnv(example, 'D=\nB=\nA=1')).toEqual({ missing: ['C'], empty: ['B', 'D'] });
    expect(validateEnv(example, 'C=\nA=')).toEqual({ missing: ['B', 'D'], empty: ['A', 'C'] });
  });

  it('ignores extra keys in .env', () => {
    expect(validateEnv(example, 'A=1\nB=2\nC=3\nD=4\nEXTRA=\nOTHER=5')).toEqual({
      missing: [],
      empty: [],
    });
  });

  it('allows each optional key to be empty or missing, incl. MAGNET_TLS_DIR', () => {
    expect(OPTIONAL_ENV_KEYS).toContain('MAGNET_TLS_DIR');
    expect(validateEnv('MAGNET_TLS_DIR=\n', '')).toEqual({ missing: [], empty: [] });
    for (const key of OPTIONAL_ENV_KEYS) {
      expect(validateEnv(`A=\n${key}=\n`, 'A=1')).toEqual({ missing: [], empty: [] });
      expect(validateEnv(`A=\n${key}=\n`, `A=1\n${key}=`)).toEqual({ missing: [], empty: [] });
    }
  });

  it('honours a custom optional list', () => {
    expect(validateEnv(example, 'A=1', ['B', 'C', 'D'])).toEqual({ missing: [], empty: [] });
    expect(validateEnv('POSTGRES_PORT=\n', '', []).missing).toEqual(['POSTGRES_PORT']);
  });

  it('passes a .env built from the real .env.example keys with "x" values', () => {
    const envText = exampleKeys.map((key) => `${key}=x`).join('\n');
    expect(validateEnv(exampleText, envText)).toEqual({ missing: [], empty: [] });
  });

  it('flags every required key of the real .env.example when blank', () => {
    const required = exampleKeys.filter((key) => !OPTIONAL_ENV_KEYS.includes(key));
    expect(validateEnv(exampleText, '')).toEqual({ missing: required, empty: [] });
    expect(validateEnv(exampleText, exampleText)).toEqual({ missing: [], empty: required });
  });
});

describe('formatEnvReport', () => {
  it('is an empty string when nothing is wrong', () => {
    expect(formatEnvReport({ missing: [], empty: [] })).toBe('');
  });

  it('names every missing and empty key', () => {
    const expected = [
      '.env is incomplete (compare with .env.example):',
      '  missing keys (2): A, B',
      '  empty keys (1): C',
      'Fill them in and re-run `pnpm dev:all`.',
    ].join('\n');
    expect(formatEnvReport({ missing: ['A', 'B'], empty: ['C'] })).toBe(expected);
  });
});

describe('interpolate', () => {
  it('substitutes plain references; unset becomes empty', () => {
    expect(interpolate('a ${X} b $X', { X: '1' })).toBe('a 1 b $X');
    expect(interpolate('x${MISSING}y', {})).toBe('xy');
  });

  it('uses the default of :- when unset or empty, and - only when unset', () => {
    expect(interpolate('${X:-d}', {})).toBe('d');
    expect(interpolate('${X:-d}', { X: '' })).toBe('d');
    expect(interpolate('${X:-d}', { X: 'v' })).toBe('v');
    expect(interpolate('${X-d}', {})).toBe('d');
    expect(interpolate('${X-d}', { X: '' })).toBe('');
  });

  it('throws with the message for :? when unset or empty', () => {
    expect(() => interpolate('${X:?boom}', {})).toThrow('X: boom');
    expect(() => interpolate('${X:?boom}', { X: '' })).toThrow('X: boom');
    expect(() => interpolate('${X:?}', {})).toThrow('X: is required');
    expect(interpolate('${X:?boom}', { X: 'v' })).toBe('v');
  });

  it('expands several references in one string', () => {
    expect(interpolate('${A}-${B:-z}-${C}', { A: 'a', C: 'c' })).toBe('a-z-c');
  });
});

describe('buildServiceList over the real manifest', () => {
  it('returns one spec per manifest service, in manifest order', () => {
    const names = build(localDotenv()).map((spec) => spec.name);
    expect(names).toEqual(manifest.services.map((svc) => svc.name));
    expect(names).toContain('web-app');
    expect(names).toContain('vm-daemon');
  });

  it('defaults host processes to the fake VM driver with computers off when .env sets no VM_DRIVER', () => {
    const dotenv = localDotenv({ VM_DRIVER: '', COMPUTER_VMS_AVAILABLE: '' });
    expect(forService('computer-runtime', dotenv).env.VM_DRIVER).toBe('fake');
    expect(forService('platform-api', dotenv).env.COMPUTER_VMS_AVAILABLE).toBe('false');
    const agent = forService('agent-runtime', { ...dotenv, AGENT_MESSAGE_MAX_HOPS: '' }).env;
    expect(agent.COMPUTER_VMS_AVAILABLE).toBe('false');
    expect(agent.AGENT_MESSAGE_MAX_HOPS).toBe('6');
  });

  it('keeps an explicit VM_DRIVER and the compose COMPUTER_VMS_AVAILABLE default', () => {
    const dotenv = localDotenv({ VM_DRIVER: 'firecracker', COMPUTER_VMS_AVAILABLE: '' });
    expect(forService('computer-runtime', dotenv).env.VM_DRIVER).toBe('firecracker');
    expect(forService('platform-api', dotenv).env.COMPUTER_VMS_AVAILABLE).toBe('true');
  });

  it('turns computers off for an explicit fake VM_DRIVER with a blank COMPUTER_VMS_AVAILABLE', () => {
    const dotenv = localDotenv({ VM_DRIVER: 'fake', COMPUTER_VMS_AVAILABLE: '' });
    expect(forService('computer-runtime', dotenv).env.VM_DRIVER).toBe('fake');
    expect(forService('platform-api', dotenv).env.COMPUTER_VMS_AVAILABLE).toBe('false');
  });

  it('lets an explicit COMPUTER_VMS_AVAILABLE win over the fake driver default', () => {
    const dotenv = localDotenv({ VM_DRIVER: 'fake', COMPUTER_VMS_AVAILABLE: 'true' });
    expect(forService('platform-api', dotenv).env.COMPUTER_VMS_AVAILABLE).toBe('true');
  });

  it('uses pnpm for node and static services and cargo for rust', () => {
    const cmd = (name: string) => {
      const { command, args } = forService(name);
      return [command, ...args];
    };
    expect(cmd('platform-api')).toEqual(['pnpm', '--filter', '@magnet/platform-api', 'dev']);
    expect(cmd('web-app')).toEqual(['pnpm', '--filter', '@magnet/web-app', 'dev']);
    expect(cmd('policy-guard')).toEqual(['cargo', 'run', '-p', 'policy-guard']);
  });

  it('builds a localhost DATABASE_URL with POSTGRES_PORT defaulting to 5432', () => {
    expect(forService('platform-api').env.DATABASE_URL).toBe(
      'postgres://magnet_platform_api:platform_api_db_password-value@localhost:5432/magnet',
    );
    const env = forService('platform-api', localDotenv({ POSTGRES_PORT: '5433' })).env;
    expect(env.DATABASE_URL).toBe(
      'postgres://magnet_platform_api:platform_api_db_password-value@localhost:5433/magnet',
    );
  });

  it('gives every database-backed service its own DATABASE_URL, never the .env one', () => {
    const specs = build(localDotenv());
    const expected = manifest.services
      .filter((svc) => svc.compose?.env?.DATABASE_URL !== undefined)
      .map((svc) => svc.name);
    const withDb = specs.filter((spec) => spec.env.DATABASE_URL !== undefined);
    expect(withDb.map((spec) => spec.name)).toEqual(expected);
    const urls = withDb.map((spec) => spec.env.DATABASE_URL);
    expect(new Set(urls).size).toBe(urls.length);
    for (const url of urls) expect(url).toMatch(/^postgres:\/\/.+@localhost:5432\/magnet$/);
    expect(forService('policy-guard').env.DATABASE_URL).toBe(
      'postgres://magnet_policy_guard:policy_guard_db_password-value@localhost:5432/magnet',
    );
    for (const spec of specs) expect(Object.values(spec.env)).not.toContain('database_url-value');
  });

  it('gives tool-mcp-registry its own DATABASE_URL, mTLS files and PORT/GRPC_PORT (#335)', () => {
    const { env } = forService('tool-mcp-registry');
    expect(env.DATABASE_URL).toBe(
      'postgres://magnet_tool_registry:tool_registry_db_password-value@localhost:5432/magnet',
    );
    expect(env.GRPC_TLS_CERT).toBe(join(defaultTlsBase, 'tool-mcp-registry', 'tls.crt'));
    expect(env.GRPC_TLS_CA).toBe(join(defaultTlsBase, 'tool-mcp-registry', 'bundle.pem'));
    expect(env.PORT).toBe('4070');
    expect(env.GRPC_PORT).toBe('4111');
  });

  it('localizes REGISTRY_URL, TEMPORAL_ADDRESS and VAULT_ADDR', () => {
    const api = manifest.services.find((s) => s.name === 'platform-api');
    const url = api?.compose?.env?.REGISTRY_URL?.replace('agent-registry', 'localhost');
    expect(forService('platform-api').env.REGISTRY_URL).toBe(url);
    expect(forService('agent-runtime').env.TEMPORAL_ADDRESS).toBe('localhost:7233');
  });

  it('reaches Vault over its TLS listener 8210 and trusts the Compose dev CA, never plain 8200 (#819)', () => {
    const composeCa = resolve(composeDir, '../../infra/tls/dev/ca.crt');
    for (const name of ['model-gateway', 'oauth-broker', 'egress-proxy']) {
      const { env } = forService(name);
      expect(env.VAULT_ADDR, name).toBe('https://localhost:8210');
      // The CA that signed Vault's cert (tls-init), not the separate dev:all CA or the container bundle.
      if (name === 'model-gateway') expect(env.NODE_EXTRA_CA_CERTS, name).toBe(composeCa);
      else expect(env.VAULT_CACERT, name).toBe(composeCa);
      expect(JSON.stringify(env), name).not.toContain('8200');
      expect(JSON.stringify(env), name).not.toContain('/var/run/magnet/tls');
    }
  });

  it('follows MAGNET_TLS_DIR for the Vault CA, relative to deploy/compose (#819)', () => {
    const rel = forService('oauth-broker', localDotenv({ MAGNET_TLS_DIR: '../../certs' })).env;
    expect(rel.VAULT_CACERT).toBe(resolve(composeDir, '../../certs/ca.crt'));
    const abs = forService('egress-proxy', localDotenv({ MAGNET_TLS_DIR: '/srv/tls' })).env;
    expect(abs.VAULT_CACERT).toBe('/srv/tls/ca.crt');
  });

  it('lets a .env VAULT_ADDR win over the localized TLS address (#819)', () => {
    const dotenv = localDotenv({ VAULT_ADDR: 'https://vault.example:8210' });
    expect(forService('model-gateway', dotenv).env.VAULT_ADDR).toBe('https://vault.example:8210');
  });

  it('gives each Vault client its own token from .env (#819)', () => {
    for (const n of ['model-gateway', 'oauth-broker', 'egress-proxy'])
      expect(forService(n).env.VAULT_TOKEN).toBe(`vault_${n.replace('-', '_')}_token-value`);
  });

  it('lets a .env override of REGISTRY_URL win without localizing it', () => {
    const dotenv = localDotenv({ REGISTRY_URL: 'http://agent-registry:9' });
    expect(forService('platform-api', dotenv).env.REGISTRY_URL).toBe('http://agent-registry:9');
  });

  it('maps policy-guard TLS under infra/tls/dev-all; tlsDir wins; MAGNET_TLS_DIR ignored', () => {
    const { env } = forService('policy-guard', localDotenv({ MAGNET_TLS_DIR: '/srv/tls' }));
    expect(env.GUARD_TLS_CERT).toBe(join(defaultTlsBase, 'policy-guard', 'tls.crt'));
    expect(env.GUARD_SIGNING_KEY_DIR).toBe(join(defaultTlsBase, 'policy-guard', 'guard-keys'));
    expect(env.GUARD_KEYSET_ROOT_KEY_DIR).toBe(
      join(defaultTlsBase, 'policy-guard', 'guard-root-key'),
    );
    const guard = buildServiceList(manifest, localDotenv(), { composeDir, tlsDir: '/x/tls' });
    expect(guard.find((s) => s.name === 'policy-guard')?.env.GUARD_TLS_CERT).toBe(
      join('/x/tls', 'policy-guard', 'tls.crt'),
    );
  });

  it('maps egress-proxy TLS and localizes policy-guard EGRESS_KEYS_URL keeping https', () => {
    const { env } = forService('egress-proxy');
    expect(env.EGRESS_TLS_CERT).toBe(join(defaultTlsBase, 'egress-proxy', 'tls.crt'));
    expect(forService('policy-guard').env.EGRESS_KEYS_URL).toBe('https://localhost:4211');
  });

  it('keeps container-only SPIRE socket env off host processes, and the Guard keys that need it', () => {
    const runtime = forService('agent-runtime').env;
    expect(runtime.SPIRE_SERVER_ADDRESS).toBeUndefined();
    expect(runtime.GUARD_URL).toBe('https://localhost:4201');
    const worker = forService('agent-worker').env;
    for (const key of ['SPIRE_AGENT_ADMIN_SOCKET', 'GUARD_URL', 'GUARD_TLS_CA']) {
      expect(worker[key]).toBeUndefined();
    }
  });

  it('localizes platform-api internal listener and agent-worker ROUTINES_API_* for host processes', () => {
    expect(forService('platform-api').env.INTERNAL_PORT).toBe('4001');
    const worker = forService('agent-worker').env;
    expect(worker.ROUTINES_API_URL).toBe('https://localhost:4001');
    expect(worker.ROUTINES_API_TLS_CERT).toBe(join(defaultTlsBase, 'agent-worker', 'tls.crt'));
    expect(worker.ROUTINES_API_TLS_KEY).toBe(join(defaultTlsBase, 'agent-worker', 'tls.key'));
    expect(worker.ROUTINES_API_TLS_CA).toBe(join(defaultTlsBase, 'agent-worker', 'bundle.pem'));
  });

  it('keeps host computer-runtime Firecracker state and archive dirs (named volumes, not sockets)', () => {
    const env = forService('computer-runtime', localDotenv({ VM_DRIVER: 'firecracker' })).env;
    expect(env.FIRECRACKER_STATE_DIR).toBe('/var/lib/magnet/firecracker');
    expect(env.FIRECRACKER_ARCHIVE_DIR).toBe('/var/lib/magnet/cold-tier');
  });

  it('drops manifest values that are empty', () => {
    // oauth-broker's RUST_LOG is '' in the manifest env and set nowhere else: dropped, not ''.
    const broker = manifest.services.find((s) => s.name === 'oauth-broker');
    expect(broker?.env).toHaveProperty('RUST_LOG', '');
    expect(forService('oauth-broker').env).not.toHaveProperty('RUST_LOG');
    const api = forService('platform-api').env;
    // Set (not empty) for the default stack, localized for the host process (#335): the
    // platform-api client cert (GUARD_TLS_*) is mapped to the dev:all TLS directory.
    expect(api.GUARD_URL).toBe('https://localhost:4201');
    expect(api.GUARD_TLS_CERT).toBe(join(defaultTlsBase, 'platform-api', 'tls.crt'));
    expect(api.GUARD_TLS_CA).toBe(join(defaultTlsBase, 'platform-api', 'bundle.pem'));
    expect(api.TOOL_REGISTRY_URL).toBe('https://localhost:4111');
    expect(forService('agent-runtime').env.TOOL_REGISTRY_URL).toBe('https://localhost:4111');
  });

  it('gives web-app exactly the non-empty VITE_* build args and no PORT', () => {
    const args = manifest.services.find((svc) => svc.name === 'web-app')?.build?.args ?? {};
    const viteKeys = Object.keys(args).filter((key) => key.startsWith('VITE_'));
    const expected = Object.fromEntries(viteKeys.map((key) => [key, `${key.toLowerCase()}-value`]));
    expect(Object.keys(expected).length).toBeGreaterThan(0);
    const env = forService('web-app').env;
    expect(env).toEqual(expected);
    // The version build args stay off the dev server: dev:all shows no version (#396).
    for (const key of ['GIT_SHA', 'BUILT_AT']) expect(env).not.toHaveProperty(key);
    const web = manifest.services.filter((svc) => svc.name === 'web-app');
    const [only] = buildServiceList({ services: web }, {}, { composeDir });
    expect(only.env).toEqual({});
  });

  it('throws naming the service and variable when a :? variable is missing or empty', () => {
    const dotenv = localDotenv();
    delete dotenv.PLATFORM_API_DB_PASSWORD;
    expect(() => build(dotenv)).toThrow(/platform-api: PLATFORM_API_DB_PASSWORD: set in \.env/);
    expect(() => build(localDotenv({ VAULT_MODEL_GATEWAY_TOKEN: '' }))).toThrow(
      /model-gateway: VAULT_MODEL_GATEWAY_TOKEN/,
    );
  });
});

describe('buildServiceList precedence (fixture manifest)', () => {
  const fixture = {
    services: [
      {
        name: 'fixture',
        language: 'node',
        package: '@x/fixture',
        ports: { http: 1000, grpc: 1001 },
        env: {
          A: 'manifest',
          B: 'manifest',
          C: 'manifest',
          D: 'manifest',
          E: 'manifest',
          PORT: 'manifest',
          PEER: 'http://other:1',
          EMPTY: '',
        },
        compose: { env: { C: '${C_SRC}', D: '${NOPE:-}', F: '${C_SRC}' } },
      },
      { name: 'other', language: 'node', package: '@x/other', env: {} },
    ],
  };
  const run = (dotenv: Record<string, string>) =>
    buildServiceList(fixture, dotenv, { composeDir }).find((spec) => spec.name === 'fixture');

  it('orders manifest env < derived ports < compose.env < same-name .env', () => {
    const dotenv = { B: 'dotenv', C: 'dotenv', C_SRC: 'compose', E: '', PORT: '9', UNLISTED: 'u' };
    expect(run(dotenv)?.env).toEqual({
      A: 'manifest',
      B: 'dotenv',
      C: 'dotenv',
      D: 'manifest',
      E: 'manifest',
      F: 'compose',
      PORT: '9',
      GRPC_PORT: '1001',
      PEER: 'http://localhost:1',
    });
  });
});
