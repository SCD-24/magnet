import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse, parseAllDocuments } from 'yaml';

/**
 * #977 follow-up L1: MAGNET_LICENSE_KEY is a credential. Helm reads it from Vault through an
 * optional secretEnv entry; it is never a plain env value in the Deployment spec (which also ends up
 * in the Helm release Secret). Compose keeps reading it from .env.
 */
const root = fileURLToPath(new URL('..', import.meta.url));
const chart = join(root, 'deploy/helm/magnet');
const read = (rel: string): string => readFileSync(join(root, rel), 'utf8');

const helmAvailable =
  spawnSync('helm', ['version', '--short'], { encoding: 'utf8' }).status === 0 &&
  existsSync(join(chart, 'charts'));
// CI must render the chart; the no-skipped-tests gate would otherwise only notice a skip.
const helmRequired = process.env['CI'] === 'true';

type Ref = { path: string; key: string; optional?: boolean };
type Values = {
  services: Record<string, { env: Record<string, string>; secretEnv: Record<string, Ref> }>;
};

function helm(...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync('helm', ['template', 'magnet', chart, '--namespace', 'magnet', ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

type Doc = {
  kind?: string;
  metadata?: { name?: string };
  spec?: Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
};
const docs = (rendered: string): Doc[] =>
  parseAllDocuments(rendered).map((d) => d.toJS() as Doc | null) as Doc[];

describe('MAGNET_LICENSE_KEY comes from Vault in Helm (#977 L1)', () => {
  const values = parse(read('deploy/helm/magnet/values.yaml')) as Values;
  const api = values.services['platform-api'];

  it('is an optional secretEnv entry and not a plain env value of platform-api', () => {
    expect(api?.secretEnv.MAGNET_LICENSE_KEY).toEqual({
      path: 'magnet/platform-api/license',
      key: 'license_key',
      optional: true,
    });
    expect(api?.env).not.toHaveProperty('MAGNET_LICENSE_KEY');
  });

  it('is in no other service as a plain env value', () => {
    for (const [name, svc] of Object.entries(values.services)) {
      expect(svc.env ?? {}, name).not.toHaveProperty('MAGNET_LICENSE_KEY');
    }
  });

  it('Compose still passes it through from .env, empty by default', () => {
    const compose = parse(read('deploy/compose/services.generated.yml')) as {
      services: Record<string, { environment?: Record<string, string> }>;
    };
    expect(compose.services['platform-api']?.environment?.['MAGNET_LICENSE_KEY']).toBe(
      '${MAGNET_LICENSE_KEY:-}',
    );
  });

  it('the Vault seed script skips optional entries (a random value is not a valid key)', () => {
    expect(read('deploy/ci/seed-vault.sh')).toMatch(/if \(ref\.optional\) continue;/);
  });

  describe.skipIf(!helmAvailable && !helmRequired)('rendered chart', () => {
    const rendered = (): Doc[] => {
      const res = helm();
      expect(res.status, res.stderr).toBe(0);
      return docs(res.stdout);
    };

    it('reads the key with an optional secretKeyRef and no literal value', () => {
      const deployment = rendered().find(
        (d) => d.kind === 'Deployment' && d.metadata?.name === 'platform-api',
      );
      const env = (deployment?.spec?.['template']?.spec?.containers?.[0]?.env ?? []) as {
        name: string;
        value?: string;
        valueFrom?: { secretKeyRef?: { name: string; key: string; optional?: boolean } };
      }[];
      const entry = env.find((e) => e.name === 'MAGNET_LICENSE_KEY');
      expect(entry?.value).toBeUndefined();
      expect(entry?.valueFrom?.secretKeyRef).toEqual({
        name: 'magnet-platform-api-env-optional',
        key: 'MAGNET_LICENSE_KEY',
        optional: true,
      });
    });

    it('syncs it in its own ExternalSecret, so a missing entry cannot fail DATABASE_URL', () => {
      const all = rendered();
      const find = (name: string): Doc | undefined =>
        all.find((d) => d.kind === 'ExternalSecret' && d.metadata?.name === name);
      const optional = find('magnet-platform-api-env-optional');
      expect(optional?.spec?.['data']).toEqual([
        {
          secretKey: 'MAGNET_LICENSE_KEY',
          remoteRef: { key: 'magnet/platform-api/license', property: 'license_key' },
        },
      ]);
      const keys = (find('magnet-platform-api-env')?.spec?.['data'] ?? []).map(
        (d: { secretKey: string }) => d.secretKey,
      );
      expect(keys).toContain('DATABASE_URL');
      expect(keys).not.toContain('MAGNET_LICENSE_KEY');
    });

    it('a service without optional entries renders no -env-optional ExternalSecret', () => {
      const names = rendered()
        .filter((d) => d.kind === 'ExternalSecret')
        .map((d) => d.metadata?.name ?? '');
      expect(names.filter((n) => n.endsWith('-env-optional'))).toEqual([
        'magnet-platform-api-env-optional',
      ]);
    });

    it('refuses a plain MAGNET_LICENSE_KEY value under services.*.env (values schema: *_KEY must be a path)', () => {
      const res = helm(
        '--set-string',
        'services.platform-api.env.MAGNET_LICENSE_KEY=eyJhbGciOi.x.y',
      );
      expect(res.status).not.toBe(0);
      // Helm 3 names the path with dots, Helm 4 with slashes.
      expect(res.stderr).toMatch(/services[./]platform-api[./]env[./]MAGNET_LICENSE_KEY/);
      // Helm 4.3 echoes the rejected value in this error, so it is not asserted to be hidden: the
      // schema only stops the value from reaching the Deployment spec and the release Secret.
      // An empty value is no key: it renders nothing and is accepted.
      expect(helm('--set-string', 'services.platform-api.env.MAGNET_LICENSE_KEY=').status).toBe(0);
    });
  });
});
