import { readFileSync } from 'node:fs';
import { devNull } from 'node:os';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { OPTIONAL_ENV_KEYS, parseEnv, validateEnv } from '../scripts/dev-all-env.mjs';
import { buildSmokeEnv } from '../scripts/dev-all-smoke-env.mjs';
import { runSmoke, type SmokeOptions } from '../scripts/dev-all-smoke.mjs';
import { healthTargets, probeOnce } from '../scripts/dev-all-smoke-targets.mjs';

type Manifest = Parameters<typeof healthTargets>[0];

interface Step {
  name?: string;
  if?: string;
  run?: string;
  uses?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}

interface Workflow {
  on: Record<string, unknown>;
  permissions: Record<string, string>;
  jobs: Record<string, { needs?: string; 'timeout-minutes'?: number; steps: Step[] }>;
}

const read = (relative: string): string =>
  readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

const manifest = parse(read('../deploy/services.yaml')) as Manifest;
const exampleText = read('../.env.example');
const exampleKeys = Object.keys(parseEnv(exampleText));

const SECRET_KEY = /(_DB_PASSWORD|^(POSTGRES|KEYCLOAK_ADMIN|MINIO_[A-Z_]+)_PASSWORD)$/;

const counter = (): (() => string) => {
  let n = 0;
  return () => `secret${(n += 1)}`;
};

describe('buildSmokeEnv', () => {
  const output = buildSmokeEnv(exampleText, counter());
  const env = parseEnv(output);

  it('covers every .env.example key and passes validateEnv', () => {
    expect(Object.keys(env)).toEqual(exampleKeys);
    expect(validateEnv(exampleText, output)).toEqual({ missing: [], empty: [] });
    expect(output.endsWith('\n')).toBe(true);
  });

  it('is deterministic with an injected randomHex', () => {
    expect(buildSmokeEnv(exampleText, counter())).toBe(output);
  });

  it('gives each secret key its own value', () => {
    const secrets = exampleKeys.filter((key) => SECRET_KEY.test(key));
    const values = secrets.map((key) => env[key]);
    expect(values.length).toBeGreaterThan(0);
    expect(new Set(values).size).toBe(values.length);
  });

  it('puts MAGNET_DB_PASSWORD in DATABASE_URL', () => {
    expect(env.DATABASE_URL).toBe(
      `postgres://magnet:${env.MAGNET_DB_PASSWORD}@localhost:5432/magnet`,
    );
  });

  it('never hands out the deprecated shared Vault token, and retires it (#819)', () => {
    expect(env.VAULT_TOKEN).not.toBe(env.VAULT_DEV_ROOT_TOKEN);
    expect(env.VAULT_TOKEN).toBe(env.VAULT_EGRESS_PROXY_TOKEN);
    expect(env.VAULT_REVOKE_SHARED_TOKEN).toBe('1');
  });

  it('leaves only the optional keys empty', () => {
    const empty = Object.keys(env).filter((key) => env[key] === '');
    expect(empty.every((key) => OPTIONAL_ENV_KEYS.includes(key))).toBe(true);
  });

  it('leaves MAGNET_LICENSE_KEY empty: optional, no key means the trial (#977)', () => {
    expect(OPTIONAL_ENV_KEYS).toContain('MAGNET_LICENSE_KEY');
    expect(env.MAGNET_LICENSE_KEY).toBe('');
  });

  it('throws naming a key it does not know', () => {
    const drifted = `${exampleText}\nMYSTERY_KEY=\n`;
    expect(() => buildSmokeEnv(drifted, counter())).toThrow(/MYSTERY_KEY/);
  });
});

describe('healthTargets', () => {
  it('returns one target per manifest service with the right port and path', () => {
    const targets = healthTargets(manifest);
    expect(targets.map((target) => target.name)).toEqual(manifest.services.map((s) => s.name));
    const byName = Object.fromEntries(targets.map((target) => [target.name, target.url]));
    expect(byName['web-app']).toBe('http://localhost:5173/healthz.json');
    expect(byName['vm-daemon']).toBe('http://localhost:4230/healthz');
    expect(byName['platform-api']).toBe('http://localhost:4000/healthz');
  });

  it('throws naming a service without ports.http or healthPath', () => {
    const noPort = { services: [{ name: 'nope', healthPath: '/h' }] };
    const noPath = { services: [{ name: 'bare', ports: { http: 1 } }] };
    expect(() => healthTargets(noPort)).toThrow(/nope/);
    expect(() => healthTargets(noPath)).toThrow(/bare/);
  });
});

describe('probeOnce', () => {
  const response = (status: number) => ({
    status,
    arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
  });

  it('returns the HTTP status, 200 or not', async () => {
    expect(await probeOnce('http://x/', 50, () => Promise.resolve(response(200)))).toBe(200);
    expect(await probeOnce('http://x/', 50, () => Promise.resolve(response(503)))).toBe(503);
  });

  it('returns 0 when fetch throws', async () => {
    const failing = () => Promise.reject(new Error('ECONNREFUSED'));
    expect(await probeOnce('http://x/', 50, failing)).toBe(0);
  });
});

describe('runSmoke with a fake long-running command', () => {
  const sleeper = ['-e', 'setInterval(() => {}, 1000)'];
  const targets = [{ name: 'svc', url: 'http://127.0.0.1:1/healthz' }];
  const run = async (status: number, overrides: Partial<SmokeOptions> = {}) => {
    const out = { write: vi.fn() };
    const fetchImpl = () =>
      Promise.resolve({ status, arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) });
    const code = await runSmoke({
      command: process.execPath,
      args: sleeper,
      targets,
      fetchImpl,
      out,
      logPath: devNull,
      intervalMs: 10,
      timeoutMs: 5000,
      killGraceMs: 100,
      ...overrides,
    });
    return { code, output: out.write.mock.calls.map((call) => String(call[0])).join('') };
  };

  it('exits 0 when every target answers 200', async () => {
    const { code, output } = await run(200);
    expect(code).toBe(0);
    expect(output).toContain('ok svc /healthz -> 200');
  });

  it('exits 1 and annotates the unhealthy service on timeout', async () => {
    const { code, output } = await run(503, { timeoutMs: 50 });
    expect(code).toBe(1);
    expect(output).toContain('::error::svc /healthz -> 503');
  });

  it('exits 1 when the command exits before the targets are healthy', async () => {
    const { code, output } = await run(503, { args: ['-e', 'process.exit(3)'] });
    expect(code).toBe(1);
    expect(output).toContain('exit code 3');
  });
});

describe('dev-all-smoke workflow', () => {
  const workflow = parse(read('../.github/workflows/dev-all-smoke.yml')) as Workflow;
  const smoke = workflow.jobs.smoke;
  const runs = smoke.steps.map((step) => step.run ?? '');

  it('triggers on pull_request, push, schedule and workflow_dispatch', () => {
    expect(Object.keys(workflow.on).sort()).toEqual(
      ['pull_request', 'push', 'schedule', 'workflow_dispatch'].sort(),
    );
  });

  it('checks out the changes job blobless with only its own workflow file', () => {
    // dorny/paths-filter with inline filters reads no files: API on pull_request, git objects on push.
    const checkout = workflow.jobs.changes.steps.find((s) =>
      s.uses?.startsWith('actions/checkout@'),
    );
    expect(checkout?.with).toEqual({
      filter: 'blob:none',
      'sparse-checkout': '.github/workflows/dev-all-smoke.yml',
      'sparse-checkout-cone-mode': false,
    });
  });

  it('gates the smoke job on changes and bounds its runtime', () => {
    expect(smoke.needs).toBe('changes');
    expect(smoke['timeout-minutes']).toBeGreaterThan(0);
  });

  it('generates the env and runs the smoke script', () => {
    expect(runs.some((run) => run.includes('node scripts/dev-all-smoke-env.mjs'))).toBe(true);
    expect(runs.some((run) => run.includes('node scripts/dev-all-smoke.mjs'))).toBe(true);
  });

  it('runs the SPIRE delegated identity test between the smoke and the teardown', () => {
    const names = smoke.steps.map((step) => step.name);
    const spire = names.indexOf('SPIRE delegated identity test');
    expect(spire).toBeGreaterThan(
      runs.findIndex((run) => run.includes('node scripts/dev-all-smoke.mjs')),
    );
    expect(spire).toBeLessThan(smoke.steps.length - 1);
    const step = smoke.steps[spire];
    expect(step.env).toMatchObject({
      VITEST_SUITE: 'integration',
      REQUIRE_INTEGRATION_SERVICES: '1',
    });
    expect(step.run).toContain('--no-passWithNoTests');
    expect(step.run).toContain('spire-delegated.test.ts');
    expect(step.run).not.toContain('agent-guard-e2e');
  });

  it('always tears the compose stack down in the last step', () => {
    const last = smoke.steps[smoke.steps.length - 1];
    expect(last.if).toBe('always()');
    expect(last.run).toContain('docker compose down');
  });
});
