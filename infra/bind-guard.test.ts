import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { parseEnv } from '../scripts/dev-all-env.mjs';

// #819: refuse a non-loopback MAGNET_BIND_ADDR at startup in Compose production mode.
const path = (rel: string): string => fileURLToPath(new URL(rel, import.meta.url));
const read = (rel: string): string => readFileSync(path(rel), 'utf8');
const CHECK = path('./bind-guard/check.sh');

interface Service {
  image?: string;
  entrypoint?: string[];
  environment?: Record<string, unknown>;
  volumes?: string[];
  ports?: string[];
  depends_on?: Record<string, { condition: string }> | string[];
  restart?: string;
}
const services = (parse(read('../docker-compose.yml')) as { services: Record<string, Service> })
  .services;
const generated = (
  parse(read('../deploy/compose/services.generated.yml')) as { services: Record<string, Service> }
).services;

const run = (env: Record<string, string | undefined>) => {
  const clean: Record<string, string> = { PATH: process.env.PATH ?? '/usr/bin:/bin' };
  for (const [k, v] of Object.entries(env)) if (v !== undefined) clean[k] = v;
  return spawnSync('sh', [CHECK], { env: clean, encoding: 'utf8' });
};

describe('infra/bind-guard/check.sh', () => {
  const loopback = [
    undefined,
    '',
    '127.0.0.1',
    '127.0.1.1',
    '127.255.255.254',
    '::1',
    '[::1]',
    'localhost',
  ];
  const exposed = [
    '0.0.0.0',
    '::',
    '[::]',
    '192.168.1.10',
    '10.0.0.5',
    '100.64.0.1',
    '203.0.113.7',
    'example.com',
    '127.0.0.1.example.com',
    '127.0.0',
    '127.0.0.1.1',
    '127.256.0.1',
    '127.0.0.01x',
    '127..0.1',
    '127.0.0.1.',
    '1270.0.0.1',
    ' 127.0.0.1',
    '127.0.0.1 ',
    '::ffff:127.0.0.1',
    '127.*',
    '127.0.0.*',
  ];

  it.each(loopback)('allows loopback %j in production mode', (addr) => {
    const r = run({ MAGNET_NODE_ENV: 'production', MAGNET_BIND_ADDR: addr });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toBe('');
  });

  it.each(exposed)('refuses %j in production mode (exit 1, says why)', (addr) => {
    const r = run({ MAGNET_NODE_ENV: 'production', MAGNET_BIND_ADDR: addr });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('refusing MAGNET_BIND_ADDR');
    expect(r.stderr).toContain('production mode');
  });

  it.each([undefined, '', 'development', 'Production', 'test'])(
    'allows any address outside production mode (MAGNET_NODE_ENV=%j)',
    (mode) => {
      for (const addr of ['0.0.0.0', '192.168.1.10', '::']) {
        const r = run({ MAGNET_NODE_ENV: mode, MAGNET_BIND_ADDR: addr });
        expect(r.status, `${String(mode)} ${addr}: ${r.stderr}`).toBe(0);
      }
    },
  );

  it('has no opt-out: an override variable does not let 0.0.0.0 through', () => {
    const r = run({
      MAGNET_NODE_ENV: 'production',
      MAGNET_BIND_ADDR: '0.0.0.0',
      MAGNET_ALLOW_PUBLIC_BIND: '1',
      MAGNET_BIND_GUARD: 'off',
    });
    expect(r.status).toBe(1);
  });

  it('parses as POSIX sh', () => {
    expect(spawnSync('sh', ['-n', CHECK]).status).toBe(0);
  });
});

describe('bind-guard Compose wiring (#819)', () => {
  it('is a one-shot running the check with the two variables and the script mounted read-only', () => {
    const guard = services['bind-guard'];
    expect(guard).toBeDefined();
    expect(guard?.entrypoint).toEqual(['/bin/sh', '/bind-guard/check.sh']);
    expect(guard?.environment).toEqual({
      MAGNET_NODE_ENV: '${MAGNET_NODE_ENV:-}',
      MAGNET_BIND_ADDR: '${MAGNET_BIND_ADDR:-}',
    });
    expect(guard?.volumes).toEqual(['./infra/bind-guard/check.sh:/bind-guard/check.sh:ro']);
    expect(guard?.restart).toBe('no');
    expect(guard?.ports).toBeUndefined();
    // Same image as the other alpine one-shot, so no extra pull.
    expect(guard?.image).toBe(services['spire-socket-init']?.image);
  });

  it('makes every service that publishes a port wait for it to complete successfully', () => {
    let count = 0;
    for (const [file, svcs] of [
      ['docker-compose.yml', services],
      ['services.generated.yml', generated],
    ] as const) {
      for (const [name, svc] of Object.entries(svcs)) {
        if ((svc.ports ?? []).length === 0) continue;
        count += 1;
        const deps = svc.depends_on;
        expect(Array.isArray(deps), `${file} ${name}: depends_on must be the long form`).toBe(
          false,
        );
        expect(
          (deps as Record<string, { condition: string }> | undefined)?.['bind-guard'],
          `${file} ${name}`,
        ).toEqual({ condition: 'service_completed_successfully' });
      }
    }
    // postgres, temporal, temporal-ui, keycloak, vault, minio and the generated app services.
    expect(count).toBeGreaterThan(10);
  });

  it('production.env sets the mode the guard reads', () => {
    const env = parseEnv(read('../deploy/compose/production.env'));
    expect(env.MAGNET_NODE_ENV).toBe('production');
    const r = run({ MAGNET_NODE_ENV: env.MAGNET_NODE_ENV, MAGNET_BIND_ADDR: '0.0.0.0' });
    expect(r.status).toBe(1);
  });
});
