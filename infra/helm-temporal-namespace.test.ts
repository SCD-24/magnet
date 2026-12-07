import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseAllDocuments } from 'yaml';

/**
 * The in-cluster Temporal gets namespace `default` (every service's TEMPORAL_NAMESPACE, 24h retention
 * like compose) from the subchart's namespace job; workers refuse to start without it. It is a plain
 * Job, not a post-install hook: `helm install --wait` runs post-install hooks only after every
 * Deployment is Ready.
 */
const root = fileURLToPath(new URL('..', import.meta.url));
const chart = join(root, 'deploy/helm/magnet');

const helmAvailable =
  spawnSync('helm', ['version', '--short'], { encoding: 'utf8' }).status === 0 &&
  existsSync(join(chart, 'charts'));

const SELFHOST = [
  '-f',
  join(chart, 'values-selfhost.yaml'),
  '--set',
  'temporal.server.image.tag=ci',
  '--set',
  'keycloak.externalUrl=https://sso.example.com/auth',
];
const KIND = ['-f', join(chart, 'ci/kind-values.yaml')];

interface Job {
  kind?: string;
  metadata?: { name?: string; annotations?: Record<string, string> };
  spec?: {
    template?: {
      spec?: {
        initContainers?: {
          name?: string;
          args?: string[];
          env?: { name: string; value?: string }[];
        }[];
      };
    };
  };
}

function namespaceJobs(...args: string[]): Job[] {
  const res = spawnSync('helm', ['template', 'magnet', chart, '--namespace', 'magnet', ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.status !== 0) throw new Error(res.stderr);
  return parseAllDocuments(res.stdout)
    .map((d) => d.toJS() as Job | null)
    .filter(
      (d): d is Job =>
        d?.kind === 'Job' && d.metadata?.name?.startsWith('temporal-namespace') === true,
    );
}

describe.skipIf(!helmAvailable)(
  'Temporal namespace job (needs helm and `deploy/ci/helm-deps.sh`)',
  () => {
    // Dev has no internal frontend (no authorizer); the TLS overlays use it with the internode certificate.
    it.each([
      ['kind', KIND, /^temporal-internal-frontend:/, 'true'],
      ['selfhost', SELFHOST, /^temporal-internal-frontend:/, 'true'],
      ['dev', [], /^temporal-frontend:/, undefined],
    ] as const)('%s: creates namespace default in a plain Job', (_name, args, address, tls) => {
      const jobs = namespaceJobs(...args);
      expect(jobs).toHaveLength(1);
      expect(jobs[0]?.metadata?.annotations?.['helm.sh/hook']).toBeUndefined();
      const init = jobs[0]?.spec?.template?.spec?.initContainers ?? [];
      expect(init.map((c) => c.name)).toEqual(['create-default-namespace']);
      // 24h retention, like compose's temporal-init (TEMPORAL_NAMESPACE_RETENTION), not the subchart's 3d.
      expect(init[0]?.args?.join(' ')).toMatch(
        /temporal operator namespace create -n default --retention 24h$/,
      );
      const env = Object.fromEntries((init[0]?.env ?? []).map((e) => [e.name, e.value ?? '']));
      expect(env['TEMPORAL_ADDRESS']).toMatch(address);
      expect(env['TEMPORAL_TLS']).toBe(tls);
      if (tls) expect(env['TEMPORAL_TLS_SERVER_NAME']).toBe('temporal-internode');
    });
  },
);
