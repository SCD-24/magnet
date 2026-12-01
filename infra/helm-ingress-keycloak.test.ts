import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse, parseAllDocuments } from 'yaml';

/**
 * #930: the public ingress must not route the Keycloak admin console, the admin REST API or the
 * master realm. Only the magnet realm and the static assets its login pages load are published.
 */
const root = fileURLToPath(new URL('..', import.meta.url));
const chart = join(root, 'deploy/helm/magnet');
const read = (rel: string): string => readFileSync(join(root, rel), 'utf8');

const helmAvailable =
  spawnSync('helm', ['version', '--short'], { encoding: 'utf8' }).status === 0 &&
  existsSync(join(chart, 'charts'));
// CI must render the chart; the no-skipped-tests gate would otherwise only notice a skip.
const helmRequired = process.env['CI'] === 'true';

const SAAS = [
  '-f',
  join(chart, 'values-saas.yaml'),
  '--set',
  'temporal.server.image.tag=ci',
  '--set',
  'global.requireDigest=false',
];
const EXPOSE = ['--set', 'ingress.keycloak.exposeAdmin=true'];
// Production services need an https OIDC issuer (#905) when the in-cluster Keycloak is off.
const EXTERNAL_KC = [
  '--set',
  'keycloak.enabled=false',
  '--set',
  'keycloak.externalUrl=https://sso.example.com/auth',
];

type IngressPath = { path: string; pathType: string; backend: { service: { name: string } } };
type Ingress = {
  kind?: string;
  spec?: { rules?: { host: string; http: { paths: IngressPath[] } }[] };
};

function ingress(...args: string[]): Ingress {
  const res = spawnSync(
    'helm',
    [
      'template',
      'magnet',
      chart,
      '--namespace',
      'magnet',
      '--show-only',
      'templates/ingress.yaml',
      ...args,
    ],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  if (res.status !== 0) throw new Error(res.stderr);
  const doc = parseAllDocuments(res.stdout)
    .map((d) => d.toJS() as Ingress | null)
    .find((d) => d?.kind === 'Ingress');
  if (!doc) throw new Error('no Ingress rendered');
  return doc;
}

/** The backend an ingress controller picks for a request path: the longest matching Prefix (whole segments). */
function backendFor(ing: Ingress, host: string, requestPath: string): string | undefined {
  const paths = ing.spec?.rules?.find((r) => r.host === host)?.http.paths ?? [];
  const matches = paths.filter((p) => {
    expect(p.pathType).toBe('Prefix');
    const prefix = p.path.replace(/\/+$/, '');
    return prefix === '' || requestPath === prefix || requestPath.startsWith(`${prefix}/`);
  });
  matches.sort((a, b) => b.path.length - a.path.length);
  return matches[0]?.backend.service.name;
}

const HOST = 'app.magnet.example';
const BLOCKED = [
  '/auth',
  '/auth/',
  '/auth/admin',
  '/auth/admin/',
  '/auth/admin/master/console/',
  '/auth/admin/realms/magnet/users',
  '/auth/realms/master',
  '/auth/realms/master/',
  '/auth/realms/master/protocol/openid-connect/auth',
  '/auth/realms/master/protocol/openid-connect/token',
  '/auth/realms/master/account',
  '/auth/realms/magnet-other/protocol/openid-connect/auth',
  '/auth/realms',
  '/auth/js/keycloak.js',
  '/auth/metrics',
  '/auth/health',
];
const PUBLIC = [
  '/auth/realms/magnet',
  '/auth/realms/magnet/.well-known/openid-configuration',
  '/auth/realms/magnet/protocol/openid-connect/auth',
  '/auth/realms/magnet/protocol/openid-connect/token',
  '/auth/realms/magnet/protocol/openid-connect/certs',
  '/auth/realms/magnet/login-actions/authenticate',
  '/auth/realms/magnet/account',
  '/auth/resources/abc123/login/keycloak.v2/css/login.css',
];

describe('Keycloak is not published beyond the magnet realm (#930)', () => {
  it('defaults ingress.keycloak.exposeAdmin to false and has it in the schema', () => {
    const values = parse(read('deploy/helm/magnet/values.yaml')) as {
      ingress: { keycloak: { exposeAdmin: boolean } };
    };
    expect(values.ingress.keycloak).toEqual({ exposeAdmin: false });
    for (const overlay of ['values-saas.yaml', 'values-selfhost.yaml']) {
      const v = parse(read(`deploy/helm/magnet/${overlay}`)) as {
        ingress?: { keycloak?: unknown };
      };
      expect(v.ingress?.keycloak, overlay).toBeUndefined();
    }
    const schema = JSON.parse(read('deploy/helm/magnet/values.schema.json')) as {
      properties: {
        ingress: {
          properties: { keycloak: { additionalProperties: boolean; properties: object } };
        };
      };
    };
    const kc = schema.properties.ingress.properties.keycloak;
    expect(kc.additionalProperties).toBe(false);
    expect(Object.keys(kc.properties)).toEqual(['exposeAdmin']);
  });

  it('keeps the Traefik settings the allow-list relies on in the tofu cluster module', () => {
    // The test below models whole-segment Prefix matching; Traefik only does that with strictPrefixMatching, and
    // %2F must be refused so /auth/realms/magnet%2f..%2fmaster never reaches Keycloak.
    const cluster = read('infra/tofu/modules/cluster/main.tf');
    const traefik = /resource "helm_release" "traefik" \{[\s\S]*?\n\}\n/.exec(cluster)?.[0] ?? '';
    const setting = (name: string): string | undefined =>
      new RegExp(
        `set \\{\\s*name\\s*=\\s*"${name.replace(/\./g, '\\.')}"\\s*value\\s*=\\s*"([^"]*)"`,
      ).exec(traefik)?.[1];
    expect(setting('providers.kubernetesIngress.strictPrefixMatching')).toBe('true');
    expect(setting('ports.websecure.http.encodedCharacters.allowEncodedSlash')).toBe('false');
    expect(setting('ports.websecure.http.encodedCharacters.allowEncodedBackSlash')).toBe('false');
  });

  it.skipIf(!helmAvailable)('renders when ingress.keycloak is nulled out (not exposed)', () => {
    const ing = ingress(...SAAS, '--set', 'ingress.keycloak=null');
    expect(backendFor(ing, HOST, '/auth/admin')).toBe('web-app');
    expect(backendFor(ing, HOST, '/auth/realms/magnet/protocol/openid-connect/auth')).toBe(
      'keycloak-http',
    );
  });

  it('no longer tells operators to use the public /auth/admin', () => {
    const notes = read('deploy/helm/magnet/templates/NOTES.txt');
    expect(notes).not.toMatch(/console \(\/auth\/admin\)/);
    expect(notes).toContain('kubectl -n {{ .Release.Namespace }} port-forward svc/keycloak-http');
  });

  it.runIf(helmRequired)('has helm and the chart dependencies in CI', () => {
    expect(helmAvailable, 'run deploy/ci/helm-deps.sh after setup-helm').toBe(true);
  });

  describe.skipIf(!helmAvailable)('helm template (needs helm and `deploy/ci/helm-deps.sh`)', () => {
    it('SaaS: routes the magnet realm and /auth/resources to Keycloak, nothing else under /auth', () => {
      const ing = ingress(...SAAS);
      const kcPaths = (ing.spec?.rules ?? [])
        .flatMap((r) => r.http.paths)
        .filter((p) => p.backend.service.name === 'keycloak-http')
        .map((p) => p.path)
        .sort();
      expect(kcPaths).toEqual(['/auth/realms/magnet', '/auth/resources']);
    });

    it('SaaS: admin console, admin API, master realm and the rest of /auth fall through to the web-app', () => {
      const ing = ingress(...SAAS);
      for (const p of BLOCKED) expect(backendFor(ing, HOST, p), p).toBe('web-app');
    });

    it('SaaS: the magnet realm login, OIDC and account paths still reach Keycloak', () => {
      const ing = ingress(...SAAS);
      for (const p of PUBLIC) expect(backendFor(ing, HOST, p), p).toBe('keycloak-http');
    });

    it('no other host reaches Keycloak', () => {
      const ing = ingress(...SAAS);
      for (const r of ing.spec?.rules ?? []) {
        if (r.host === HOST) continue;
        for (const p of r.http.paths)
          expect(p.backend.service.name, r.host).not.toBe('keycloak-http');
      }
    });

    it('exposeAdmin=true opts back in to the whole /auth prefix', () => {
      const ing = ingress(...SAAS, ...EXPOSE);
      for (const p of [...BLOCKED.filter((b) => b.startsWith('/auth/')), ...PUBLIC]) {
        expect(backendFor(ing, HOST, p), p).toBe('keycloak-http');
      }
    });

    it('keycloak.enabled=false renders no Keycloak route, with or without exposeAdmin', () => {
      for (const extra of [[], EXPOSE]) {
        const ing = ingress(...SAAS, ...EXTERNAL_KC, ...extra);
        for (const p of [...BLOCKED, ...PUBLIC])
          expect(backendFor(ing, HOST, p), p).toBe('web-app');
      }
    });

    it('rejects an unknown ingress.keycloak key (typo of exposeAdmin cannot silently open or close it)', () => {
      const res = spawnSync(
        'helm',
        ['template', 'magnet', chart, ...SAAS, '--set', 'ingress.keycloak.exposeAdmn=true'],
        { encoding: 'utf8' },
      );
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain('exposeAdmn');
    });

    it('NOTES.txt points to kubectl port-forward and says the console is not published', () => {
      const res = spawnSync(
        'helm',
        ['install', 'magnet', chart, '--namespace', 'magnet', '--dry-run=client', ...SAAS],
        { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
      );
      expect(res.status, res.stderr).toBe(0);
      const notes = res.stdout.slice(res.stdout.indexOf('NOTES:'));
      expect(notes).toContain('NOT published on the ingress');
      expect(notes).toContain('kubectl -n magnet port-forward svc/keycloak-http 8080:80');
      expect(notes).toContain('keycloak realm magnet at /auth/realms/magnet');
      expect(notes).not.toContain('console (/auth/admin)');
    });

    it('NOTES.txt warns when exposeAdmin=true', () => {
      const res = spawnSync(
        'helm',
        [
          'install',
          'magnet',
          chart,
          '--namespace',
          'magnet',
          '--dry-run=client',
          ...SAAS,
          ...EXPOSE,
        ],
        { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
      );
      expect(res.status, res.stderr).toBe(0);
      const notes = res.stdout.slice(res.stdout.indexOf('NOTES:'));
      expect(notes).toContain('ingress.keycloak.exposeAdmin=true');
      expect(notes).toContain('WHOLE /auth prefix');
      expect(notes).not.toContain('NOT published on the ingress');
    });
  });
});
