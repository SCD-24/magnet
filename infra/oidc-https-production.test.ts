import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse, parseAllDocuments } from 'yaml';

/**
 * #905 L2: in production the guard, platform-api and event-ingestion fetch OIDC discovery and keys
 * over TLS only. Helm refuses to render a plaintext issuer for a production service; Compose passes
 * the explicit opt-in through.
 */
const root = fileURLToPath(new URL('..', import.meta.url));
const chart = join(root, 'deploy/helm/magnet');
const read = (rel: string): string => readFileSync(join(root, rel), 'utf8');

const helmAvailable =
  spawnSync('helm', ['version', '--short'], { encoding: 'utf8' }).status === 0 &&
  existsSync(join(chart, 'charts'));
// CI must render the chart; the no-skipped-tests gate would otherwise only notice a skip.
const helmRequired = process.env['CI'] === 'true';

const SERVICES = ['platform-api', 'event-ingestion', 'policy-guard'];
const SELFHOST = [
  '-f',
  join(chart, 'values-selfhost.yaml'),
  '--set',
  'temporal.server.image.tag=ci',
];
const HTTPS_ISSUER = ['--set', 'keycloak.externalUrl=https://sso.example.com/auth'];

function helm(...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync('helm', ['template', 'magnet', chart, '--namespace', 'magnet', ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

/** The env of each service's container in a rendered release. */
function renderedEnv(...args: string[]): Record<string, Record<string, string>> {
  const res = helm(...args);
  if (res.status !== 0) throw new Error(res.stderr);
  const out: Record<string, Record<string, string>> = {};
  for (const doc of parseAllDocuments(res.stdout)) {
    const d = doc.toJS() as {
      kind?: string;
      metadata?: { name?: string };
      spec?: {
        template?: { spec?: { containers?: { env?: { name: string; value?: string }[] }[] } };
      };
    } | null;
    if (d?.kind !== 'Deployment' || d.metadata?.name === undefined) continue;
    const env = d.spec?.template?.spec?.containers?.[0]?.env ?? [];
    out[d.metadata.name] = Object.fromEntries(env.map((e) => [e.name, e.value ?? '']));
  }
  return out;
}

describe('Compose passes the plaintext opt-in through (#905)', () => {
  const manifest = parse(read('deploy/compose/services.generated.yml')) as {
    services: Record<string, { environment?: Record<string, string> }>;
  };

  it.each(SERVICES)('%s: OIDC_ALLOW_INSECURE_HTTP defaults to empty (off)', (name) => {
    const env = manifest.services[name]?.environment ?? {};
    expect(env['OIDC_ALLOW_INSECURE_HTTP']).toBe('${OIDC_ALLOW_INSECURE_HTTP:-}');
  });

  it('is documented in .env.example and production.env', () => {
    expect(read('.env.example')).toMatch(/^OIDC_ALLOW_INSECURE_HTTP=$/m);
    expect(read('deploy/compose/production.env')).toMatch(/OIDC_ALLOW_INSECURE_HTTP=1/);
  });
});

describe.skipIf(!helmAvailable && !helmRequired)(
  'Helm OIDC issuer scheme in production (#905)',
  () => {
    it('the chart is renderable here (helm and chart dependencies present)', () => {
      expect(helmAvailable).toBe(true);
    });

    it('self-host without an ingress host or externalUrl refuses to render, naming the fix', () => {
      const res = helm(...SELFHOST);
      expect(res.status).not.toBe(0);
      expect(res.stderr).toMatch(/OIDC_ISSUER of service \S+ renders as "http:\/\/keycloak-http\//);
      expect(res.stderr).toMatch(/keycloak\.externalUrl/);
      expect(res.stderr).toMatch(/OIDC_ALLOW_INSECURE_HTTP/);
    });

    it('self-host with an https keycloak.externalUrl renders https issuers for every production service', () => {
      const env = renderedEnv(...SELFHOST, ...HTTPS_ISSUER);
      for (const name of SERVICES) {
        expect(env[name]?.['OIDC_ISSUER'], name).toBe('https://sso.example.com/auth/realms/magnet');
      }
    });

    it('self-host with an ingress host and TLS renders an https issuer', () => {
      const env = renderedEnv(
        ...SELFHOST,
        '--set',
        'ingress.enabled=true',
        '--set',
        'ingress.host=app.example.com',
        '--set',
        'ingress.tls.enabled=true',
        '--set',
        'ingress.tls.secretName=magnet-tls',
      );
      expect(env['platform-api']?.['OIDC_ISSUER']).toBe(
        'https://app.example.com/auth/realms/magnet',
      );
    });

    it('refuses an ingress host without TLS (plain http issuer)', () => {
      const res = helm(
        ...SELFHOST,
        '--set',
        'ingress.enabled=true',
        '--set',
        'ingress.host=app.example.com',
      );
      expect(res.status).not.toBe(0);
      expect(res.stderr).toMatch(/renders as "http:\/\/app\.example\.com/);
    });

    it('an https externalUrl in any case is accepted, an http one is refused', () => {
      expect(
        helm(...SELFHOST, '--set', 'keycloak.externalUrl=HTTPS://sso.example.com/auth').status,
      ).toBe(0);
      const res = helm(...SELFHOST, '--set', 'keycloak.externalUrl=http://sso.example.com/auth');
      expect(res.status).not.toBe(0);
      expect(res.stderr).toMatch(/renders as "http:\/\/sso\.example\.com/);
    });

    it('OIDC_ALLOW_INSECURE_HTTP="1" on a service accepts plaintext for that service only', () => {
      const res = helm(
        ...SELFHOST,
        '--set-string',
        'services.platform-api.env.OIDC_ALLOW_INSECURE_HTTP=1',
      );
      // platform-api passes; the next production service still refuses.
      expect(res.status).not.toBe(0);
      expect(res.stderr).not.toMatch(/of service platform-api/);
      const all = SERVICES.flatMap((n) => [
        '--set-string',
        `services.${n}.env.OIDC_ALLOW_INSECURE_HTTP=1`,
      ]);
      const ok = helm(...SELFHOST, ...all);
      expect(ok.status).toBe(0);
      expect(ok.stdout).toContain('http://keycloak-http/auth/realms/magnet');
    });

    it.each(['OIDC_ISSUER', 'OIDC_DISCOVERY_URL', 'OIDC_JWKS_URL'])(
      'refuses %s in secretEnv of a production service: its value is not checked at render time (#918)',
      (key) => {
        const secret = `{"path":"magnet/platform-api/oidc","key":"${key.toLowerCase()}"}`;
        const res = helm(
          ...SELFHOST,
          ...HTTPS_ISSUER,
          '--set-json',
          `services.platform-api.secretEnv.${key}=${secret}`,
        );
        expect(res.status).not.toBe(0);
        expect(res.stderr).toContain(`${key} of service platform-api comes from secretEnv`);
        expect(res.stderr).toMatch(/OIDC_ALLOW_INSECURE_HTTP/);
        // The explicit opt-in accepts it for that service.
        const ok = helm(
          ...SELFHOST,
          ...HTTPS_ISSUER,
          '--set-json',
          `services.platform-api.secretEnv.${key}=${secret}`,
          '--set-string',
          'services.platform-api.env.OIDC_ALLOW_INSECURE_HTTP=1',
        );
        expect(ok.status, ok.stderr).toBe(0);
        // Without NODE_ENV=production (dev defaults) it is not checked.
        expect(helm('--set-json', `services.platform-api.secretEnv.${key}=${secret}`).status).toBe(
          0,
        );
      },
    );

    it('a value other than 1 is not an opt-in', () => {
      const all = SERVICES.flatMap((n) => [
        '--set-string',
        `services.${n}.env.OIDC_ALLOW_INSECURE_HTTP=true`,
      ]);
      expect(helm(...SELFHOST, ...all).status).not.toBe(0);
    });

    it('the dev/kind defaults (no NODE_ENV=production) still render with http issuers', () => {
      expect(helm().status).toBe(0);
      expect(helm('-f', join(chart, 'ci/kind-values.yaml')).status).toBe(0);
    });

    it('the SaaS overlay renders https issuers', () => {
      const env = renderedEnv(
        '-f',
        join(chart, 'values-saas.yaml'),
        '--set',
        'temporal.server.image.tag=ci',
        '--set',
        'global.requireDigest=false',
      );
      for (const name of SERVICES) {
        expect(env[name]?.['OIDC_ISSUER']?.startsWith('https://'), name).toBe(true);
      }
    });
  },
);
