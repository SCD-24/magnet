import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { interpolate, parseEnv } from '../scripts/dev-all-env.mjs';

const read = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

interface ComposeService {
  environment?: Record<string, unknown>;
}

const generated = (
  parse(read('../deploy/compose/services.generated.yml')) as {
    services: Record<string, ComposeService>;
  }
).services;
const envExample = read('../.env.example');

const tlsTrio = (prefix: string): string[] =>
  ['CERT', 'KEY', 'CA'].map((p) => `${prefix}_TLS_${p}`);

interface Requirement {
  /** Settings the service refuses to start without under NODE_ENV=production. */
  required: string[];
  /** Settings that must be https:// under NODE_ENV=production (a plaintext gRPC peer is refused). */
  https: string[];
}

/**
 * What NODE_ENV=production requires of each Node service the Compose stack runs, mirrored from:
 * platform-api: services/platform-api/src/config.ts:185-195 (REQUIRED_IN_PRODUCTION), main.ts:36-50,
 *   clients.ts:102; event-ingestion: src/config.ts:9-18, 44-60; agent-runtime: src/config.ts:42-52
 *   (RUNTIME_KEYS, PEER_URL_KEYS), 200-212; agent-worker: src/config.ts:128-137, main.ts:313-321;
 *   task-scheduler: src/config.ts:19, 46-52, main.ts:131 and 136; agent-registry: src/main.ts:102;
 *   tool-mcp-registry: src/main.ts:126; channel-gateway: src/main.ts:59-66 (checkPeerUrls).
 * Every gRPC/HTTP server also needs its mTLS trio once MAGNET_INSECURE_DEV_AUTH is off
 * (packages/service-kit/src/grpc.ts:145-147; channel-gateway GATEWAY_TLS_* config.ts:37-39).
 * memory-engine, model-gateway and connector-runner have no production check of their own.
 */
const REQUIREMENTS: Record<string, Requirement> = {
  'platform-api': {
    required: [
      'DATABASE_URL',
      'OIDC_ISSUER',
      'OIDC_AUDIENCE',
      'REGISTRY_URL',
      'WEB_ORIGIN',
      'GUARD_URL',
      ...tlsTrio('GUARD'),
    ],
    https: ['REGISTRY_URL', 'MODEL_GATEWAY_URL', 'MEMORY_ENGINE_URL', 'TOOL_REGISTRY_URL'],
  },
  'event-ingestion': {
    required: [
      'DATABASE_URL',
      'OIDC_ISSUER',
      'OIDC_AUDIENCE',
      'REGISTRY_URL',
      'WEB_ORIGIN',
      ...tlsTrio('CHANNEL'),
    ],
    https: ['REGISTRY_URL'],
  },
  'agent-runtime': {
    required: [
      'DATABASE_URL',
      'REGISTRY_URL',
      'MEMORY_ENGINE_URL',
      'TOOL_REGISTRY_URL',
      ...tlsTrio('RUNTIME'),
    ],
    https: ['REGISTRY_URL', 'MEMORY_ENGINE_URL'],
  },
  'agent-worker': {
    required: ['DATABASE_URL', 'MODEL_GATEWAY_URL'],
    https: ['MODEL_GATEWAY_URL', 'GUARD_URL', 'COMPUTER_URL', 'MEMORY_ENGINE_URL'],
  },
  'task-scheduler': {
    required: ['DATABASE_URL', 'REGISTRY_URL', 'TEMPORAL_ADDRESS', ...tlsTrio('GRPC')],
    https: ['REGISTRY_URL'],
  },
  'agent-registry': { required: ['DATABASE_URL', ...tlsTrio('GRPC')], https: [] },
  'tool-mcp-registry': { required: ['DATABASE_URL', ...tlsTrio('GRPC')], https: [] },
  'channel-gateway': { required: tlsTrio('GATEWAY'), https: ['REGISTRY_URL', 'GUARD_URL'] },
  'memory-engine': { required: tlsTrio('GRPC'), https: [] },
  'model-gateway': { required: tlsTrio('GRPC'), https: [] },
  'connector-runner': { required: tlsTrio('GRPC'), https: [] },
};

const envOf = (name: string): Record<string, string> =>
  Object.fromEntries(
    Object.entries(generated[name]?.environment ?? {}).map(([k, v]) => [k, String(v)]),
  );

/** Variable names a Compose value interpolates from the host `.env` (`${NAME...}`). */
const hostVars = (value: string): string[] =>
  [...value.matchAll(/\$\{([A-Z0-9_]+)/g)].map((m) => m[1] as string);

describe('Compose stack under NODE_ENV=production', () => {
  it.each(Object.entries(REQUIREMENTS))('%s: every required setting has a value', (name, req) => {
    const env = envOf(name);
    const missing = req.required.filter((key) => (env[key] ?? '').trim() === '');
    expect(missing).toEqual([]);
  });

  it.each(Object.entries(REQUIREMENTS))('%s: gRPC peer URLs are https://', (name, req) => {
    const env = envOf(name);
    const plaintext = req.https.filter((key) => !(env[key] ?? '').startsWith('https://'));
    expect(plaintext).toEqual([]);
  });

  it('every host .env variable a required value reads has a .env.example entry', () => {
    const unlisted = Object.entries(REQUIREMENTS).flatMap(([name, req]) =>
      req.required
        .flatMap((key) => hostVars(envOf(name)[key] ?? ''))
        .filter((variable) => !new RegExp(`^#?\\s*${variable}=`, 'm').test(envExample))
        .map((variable) => `${name}: ${variable}`),
    );
    expect(unlisted).toEqual([]);
  });

  it('REQUIREMENTS names exactly the Node services Compose runs', () => {
    const manifest = (
      parse(read('../deploy/services.yaml')) as { services: { name: string; language: string }[] }
    ).services;
    const node = manifest.filter((s) => s.language === 'node').map((s) => s.name);
    expect(Object.keys(REQUIREMENTS).sort()).toEqual(node.sort());
  });
});

interface ManifestService {
  name: string;
  language: string;
  deploy: { compose?: boolean };
}

const PRODUCTION_ENV = '../deploy/compose/production.env';
const KEYCLOAK_PRODUCTION_COMMAND =
  'start --import-realm --http-enabled=true --hostname-backchannel-dynamic=true';

interface KeycloakService {
  command?: string;
  environment?: Record<string, unknown>;
}
const keycloak = (
  parse(read('../docker-compose.yml')) as { services: Record<string, KeycloakService> }
).services.keycloak as KeycloakService;
/** The Keycloak argv Compose resolves with the given `--env-file` variables. */
const keycloakArgs = (vars: Record<string, string>): string[] =>
  interpolate(keycloak.command ?? '', vars).split(/\s+/);
const readProductionEnv = (): string => read(PRODUCTION_ENV);

/** Node services Compose runs, plus the two Rust services that read NODE_ENV. */
const modeServices = (): string[] =>
  (parse(read('../deploy/services.yaml')) as { services: ManifestService[] }).services
    .filter((s) => s.deploy.compose === true)
    .filter((s) => s.language === 'node' || ['egress-proxy', 'policy-guard'].includes(s.name))
    .map((s) => s.name);

/**
 * Services that still wire the flag (`${MAGNET_INSECURE_DEV_AUTH:-}`): the four gRPC servers and
 * channel-gateway's internal listener. All serve mTLS in Compose, so the flag is off unless set.
 */
const DEV_AUTH_SERVICES = [
  'agent-registry',
  'channel-gateway',
  'connector-runner',
  'memory-engine',
  'model-gateway',
];

/** A service's value for `key` as Compose resolves it from the given `--env-file` variables. */
const resolved = (name: string, key: string, vars: Record<string, string>): string | undefined => {
  const raw = envOf(name)[key];
  return raw === undefined ? undefined : interpolate(raw, vars);
};

describe('production mode via deploy/compose/production.env', () => {
  it('production.env sets only MAGNET_NODE_ENV=production, an empty MAGNET_INSECURE_DEV_AUTH and the Keycloak command', () => {
    expect(parseEnv(readProductionEnv())).toEqual({
      MAGNET_NODE_ENV: 'production',
      MAGNET_INSECURE_DEV_AUTH: '',
      MAGNET_KEYCLOAK_COMMAND: KEYCLOAK_PRODUCTION_COMMAND,
    });
  });

  it('production.env never sets MAGNET_BIND_ADDR to a non-loopback address (#787)', () => {
    // Temporal (no auth), its UI and Vault (plain HTTP) are published on MAGNET_BIND_ADDR.
    const bind = parseEnv(readProductionEnv()).MAGNET_BIND_ADDR;
    if (bind !== undefined && bind !== '') {
      expect(['127.0.0.1', 'localhost', '::1', '[::1]']).toContain(bind);
    }
    const uncommented = readProductionEnv()
      .split('\n')
      .filter((l) => !l.trimStart().startsWith('#'))
      .join('\n');
    expect(uncommented).not.toMatch(/MAGNET_BIND_ADDR\s*=\s*(0\.0\.0\.0|\[?::\]?)/);
  });

  it('production.env header says Compose production mode is not for internet-facing or multi-user use (#787)', () => {
    const header = readProductionEnv()
      .split('\n')
      .filter((l) => l.startsWith('#'))
      .join('\n');
    expect(header).toMatch(/not supported for internet-facing or multi-user/i);
    expect(header).toMatch(/Helm/);
  });

  it('production.env holds no secret-looking assignment', () => {
    const assignments = readProductionEnv()
      .split('\n')
      .filter((l) => l.trim() !== '' && !l.trim().startsWith('#'));
    for (const line of assignments) expect(line).not.toMatch(/PASSWORD|SECRET|TOKEN|KEY=/);
  });

  it.each(modeServices())(
    '%s: NODE_ENV=production and no dev opt-in under production.env',
    (name) => {
      const vars = parseEnv(readProductionEnv());
      expect(resolved(name, 'NODE_ENV', vars)).toBe('production');
      expect(resolved(name, 'MAGNET_INSECURE_DEV_AUTH', vars) ?? '').not.toBe('1');
    },
  );

  it.each(modeServices())('%s: without production.env NODE_ENV is empty', (name) => {
    expect(resolved(name, 'NODE_ENV', {})).toBe('');
  });

  it('without production.env no service gets MAGNET_INSECURE_DEV_AUTH=1 (off by default, #788)', () => {
    const on = modeServices().filter((n) => resolved(n, 'MAGNET_INSECURE_DEV_AUTH', {}) === '1');
    expect(on).toEqual([]);
  });

  it('the dev-auth services resolve to empty by default and only an explicit =1 turns them on', () => {
    for (const n of DEV_AUTH_SERVICES) {
      expect(resolved(n, 'MAGNET_INSECURE_DEV_AUTH', {}), n).toBe('');
      expect(resolved(n, 'MAGNET_INSECURE_DEV_AUTH', { MAGNET_INSECURE_DEV_AUTH: '1' }), n).toBe(
        '1',
      );
    }
    const on = modeServices().filter(
      (n) => resolved(n, 'MAGNET_INSECURE_DEV_AUTH', { MAGNET_INSECURE_DEV_AUTH: '1' }) === '1',
    );
    expect(on.sort()).toEqual(DEV_AUTH_SERVICES);
  });

  it('TOOL_REGISTRY_DB_PASSWORD is required (:? form) with no default in the generated compose', () => {
    const url = envOf('tool-mcp-registry').DATABASE_URL ?? '';
    const refs = [...url.matchAll(/\$\{TOOL_REGISTRY_DB_PASSWORD([^}]*)\}/g)].map((m) => m[1]);
    expect(refs).toEqual([':?set in .env']);
    expect(() => interpolate(url, parseEnv(readProductionEnv()))).toThrow(
      'TOOL_REGISTRY_DB_PASSWORD',
    );
  });
});

describe('Keycloak start mode (#819)', () => {
  it('runs start-dev by default (the dev stack)', () => {
    expect(keycloakArgs({})).toEqual(['start-dev', '--import-realm']);
  });

  it('runs `start` under production.env, never start-dev', () => {
    const args = keycloakArgs(parseEnv(readProductionEnv()));
    expect(args[0]).toBe('start');
    expect(args).not.toContain('start-dev');
    expect(args).toContain('--import-realm');
  });

  it('production mode serves HTTP only on purpose and never turns off the hostname check', () => {
    const args = keycloakArgs(parseEnv(readProductionEnv()));
    expect(args).toContain('--http-enabled=true');
    expect(args.join(' ')).not.toMatch(/hostname-strict|--hostname-strict=false|--hostname-url/);
  });

  it('passes KC_HOSTNAME through from the host .env without a default', () => {
    // A `KC_HOSTNAME:` pass-through leaves the variable unset when .env has none, so `start`
    // fails closed (hostname is mandatory) and start-dev is unaffected.
    expect(Object.keys(keycloak.environment ?? {})).toContain('KC_HOSTNAME');
    expect(keycloak.environment?.KC_HOSTNAME ?? null).toBeNull();
  });

  it('.env.example documents KC_HOSTNAME as optional, commented out (not in the validated set)', () => {
    expect(envExample).toMatch(/^# KC_HOSTNAME=http/m);
    expect(parseEnv(envExample)).not.toHaveProperty('KC_HOSTNAME');
  });

  it('production.env header no longer says Keycloak runs start-dev', () => {
    expect(readProductionEnv()).not.toMatch(/Keycloak runs `start-dev`/);
  });
});
