/*
 * Guards for the core-flow harness (#261): the environment each real service is started with is
 * the dev manifest's own (deploy/services.yaml via buildServiceList) with ONLY host:port values
 * (and the scheme of in-process https:// endpoints) rewritten, and the harness starts both services through their real `start()`.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  GUARD_WIRING_KEYS,
  isWiredOut,
  MANIFEST_PATH,
  REAL_SERVICES,
  deriveEnv,
  readManifest,
} from './core-flow-e2e-harness.js';
import { realStoreEnv, S3_KEYS, WORKER_S3_USER } from './core-flow-e2e-store-harness.js';
import type { Targets } from './core-flow-e2e-harness.js';

const DB_URL = 'postgres://magnet:ci-only-password@127.0.0.1:55541/magnet';
const TARGETS: Targets = {
  registry: '127.0.0.1:41001',
  gateway: '127.0.0.1:41002',
  memory: '127.0.0.1:41003',
  temporal: '127.0.0.1:41004',
};
// The in-process listeners are plaintext, so an https:// manifest endpoint is served as http://.
const HOST_PORT = /(?:https?:\/\/)?(?:localhost|127\.0\.0\.1):\d+/g;

const entries = (env: Record<string, string>): string[] =>
  Object.entries(env)
    .map(([key, value]) => `${key}=${value.replace(HOST_PORT, '<host:port>')}`)
    .sort();

/** Empty string when equal; otherwise the `-expected` / `+actual` lines that differ. */
function diff(expected: string[], actual: string[]): string {
  const lines = [
    ...expected.filter((line) => !actual.includes(line)).map((line) => `- ${line}`),
    ...actual.filter((line) => !expected.includes(line)).map((line) => `+ ${line}`),
  ];
  return lines.length === 0 ? '' : `${MANIFEST_PATH} vs the harness env:\n${lines.join('\n')}`;
}

describe('core-flow harness environment', () => {
  it.each(REAL_SERVICES)(
    '%s starts with the manifest env: its non-empty keys, only host:port rewritten',
    (service) => {
      const { manifest: all, env, rewrites } = deriveEnv(service, DB_URL, TARGETS);
      // Policy-guard (agent-runtime) and computer-runtime wiring need real peers and certs: left out in-process.
      const manifest = Object.fromEntries(
        Object.entries(all).filter(([key]) => !isWiredOut(service, key)),
      );
      // The service's own PORT is the one host:port value that is not a URL: ephemeral in-process.
      const expected = entries({
        ...Object.fromEntries(Object.entries(manifest).filter(([, v]) => v !== '')),
        PORT: '0',
      });
      expect(diff(expected, entries(env))).toBe('');
      expect(Object.keys(env).sort()).toEqual(
        Object.keys(manifest)
          .filter((key) => manifest[key] !== '')
          .sort(),
      );
      // Every rewritten value points at an in-process listener, never a localhost dev default.
      expect(Object.values(env).filter((value) => value.includes('localhost'))).toEqual([]);
      expect(Object.values(rewrites)).toContain(TARGETS.registry);
      expect(env['PORT']).toBe('0');
    },
  );

  it('declares in the manifest every env key the harness hands agent-runtime', () => {
    const yamlEnv = readManifest().services.find(
      (svc) => svc.name === 'agent-runtime',
    ) as unknown as {
      env: Record<string, string>;
    };
    const { env } = deriveEnv('agent-runtime', DB_URL, TARGETS);
    for (const [key, value] of Object.entries(yamlEnv.env)) {
      if (value === '' || GUARD_WIRING_KEYS.includes(key)) continue;
      expect(env, `${key} from ${MANIFEST_PATH}`).toHaveProperty(key);
    }
    for (const key of GUARD_WIRING_KEYS) expect(env).not.toHaveProperty(key);
    expect(env).toHaveProperty('REGISTRY_URL');
  });

  it('points every service DB login at the database named by DATABASE_URL', () => {
    const isolated =
      'postgres://magnet:ci-only-password@127.0.0.1:55541/magnet_t_run1_agent_runtime';
    for (const service of REAL_SERVICES) {
      const url = new URL(deriveEnv(service, isolated, TARGETS).env['DATABASE_URL'] ?? '');
      expect(url.host).toBe('127.0.0.1:55541');
      expect(url.pathname).toBe('/magnet_t_run1_agent_runtime');
    }
    const shared = new URL(deriveEnv('agent-runtime', DB_URL, TARGETS).env['DATABASE_URL'] ?? '');
    expect(shared.pathname).toBe('/magnet');
  });

  it('drops a key from the env only when asked, adding nothing else', () => {
    const full = deriveEnv('agent-runtime', DB_URL, TARGETS).env;
    const dropped = deriveEnv('agent-runtime', DB_URL, TARGETS, ['REGISTRY_URL']).env;
    expect(Object.keys(full).filter((key) => !(key in dropped))).toEqual(['REGISTRY_URL']);
  });

  it('leaves the object store to the run: manifest store keys are wired out, the worker gets its own user', () => {
    const run = {
      SHARED_FILES_S3_ENDPOINT: 'http://127.0.0.1:59000',
      SHARED_FILES_S3_ACCESS_KEY: 'magnet-platform-api',
      SHARED_FILES_S3_SECRET_KEY: 'ci-only-password-api',
      MINIO_AGENT_WORKER_PASSWORD: 'ci-only-password-worker',
    };
    for (const key of S3_KEYS) {
      expect(isWiredOut('agent-worker', key)).toBe(true);
      expect(deriveEnv('agent-worker', DB_URL, TARGETS).env).not.toHaveProperty(key);
    }
    expect(realStoreEnv({ ...run, UNRELATED: 'x' })).toEqual({
      SHARED_FILES_S3_ENDPOINT: 'http://127.0.0.1:59000',
      SHARED_FILES_S3_ACCESS_KEY: WORKER_S3_USER,
      SHARED_FILES_S3_SECRET_KEY: 'ci-only-password-worker',
    });
    expect(WORKER_S3_USER).toBe('magnet-agent-worker');
    expect(realStoreEnv({ ...run, SHARED_FILES_S3_ENDPOINT: '' })).toEqual({});
    expect(realStoreEnv({})).toEqual({});
    expect(() => realStoreEnv({ ...run, MINIO_AGENT_WORKER_PASSWORD: '' })).toThrow(
      /MINIO_AGENT_WORKER_PASSWORD/,
    );
  });

  it('fails loudly when a real service would keep a dev-default localhost endpoint', () => {
    expect(() => deriveEnv('agent-runtime', DB_URL, {})).toThrow(/dev-default localhost endpoint/);
  });

  it('starts agent-runtime and agent-worker through their real start() from main.ts', () => {
    const source = readFileSync(new URL('./core-flow-e2e-harness.ts', import.meta.url), 'utf8');
    expect(source).toMatch(
      /import \{[^}]*\bstart as startRuntime\b[^}]*\} from '\.\.\/\.\.\/\.\.\/\.\.\/services\/agent-runtime\/src\/main\.js'/,
    );
    expect(source).toMatch(
      /import \{[^}]*\bstart as startWorker\b[^}]*\} from '\.\.\/\.\.\/\.\.\/\.\.\/services\/agent-worker\/src\/main\.js'/,
    );
    expect(source).toMatch(/await startRuntime\(/);
    expect(source).toMatch(/await startWorker\(/);
  });
});
