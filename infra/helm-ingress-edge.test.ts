import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseAllDocuments } from 'yaml';

const root = fileURLToPath(new URL('..', import.meta.url));
const chart = join(root, 'deploy/helm/magnet');
const read = (rel: string): string => readFileSync(join(root, rel), 'utf8');

const helmAvailable =
  spawnSync('helm', ['version', '--short'], { encoding: 'utf8' }).status === 0 &&
  existsSync(join(chart, 'charts'));

const SAAS = [
  '-f',
  join(chart, 'values-saas.yaml'),
  '--set',
  'temporal.server.image.tag=ci',
  '--set',
  'global.requireDigest=false',
];
const ENTRYPOINTS = 'traefik.ingress.kubernetes.io/router.entrypoints';

function annotations(...args: string[]): Record<string, string> {
  const res = spawnSync(
    'helm',
    ['template', 'magnet', chart, '--show-only', 'templates/ingress.yaml', ...args],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  if (res.status !== 0) throw new Error(res.stderr);
  const doc = parseAllDocuments(res.stdout)
    .map((d) => d.toJS() as { kind?: string; metadata?: { annotations?: Record<string, string> } })
    .find((d) => d?.kind === 'Ingress');
  if (!doc) throw new Error('no Ingress rendered');
  return doc.metadata?.annotations ?? {};
}

function traefikBlock(): string {
  const cluster = read('infra/tofu/modules/cluster/main.tf');
  return /resource "helm_release" "traefik" \{[\s\S]*?\n\}\n/.exec(cluster)?.[0] ?? '';
}

describe('edge: HSTS and the plaintext entrypoint (#22 E1, E2)', () => {
  it('the tofu Traefik release defines an HSTS Middleware and attaches it to websecure', () => {
    const traefik = traefikBlock();
    expect(traefik).toContain('kind       = "Middleware"');
    expect(traefik).toMatch(/stsSeconds\s*=\s*31536000/);
    expect(traefik).toMatch(/stsIncludeSubdomains\s*=\s*true/);
    expect(traefik).toContain('middlewares = ["traefik-hsts@kubernetescrd"]');
    expect(traefik).toMatch(/websecure\s*=\s*\{\s*http\s*=\s*\{\s*middlewares/);
    expect(traefik).not.toMatch(/web\s*=\s*\{\s*http\s*=\s*\{\s*middlewares/);
  });

  it('the Ingress template pins the router to websecure only when TLS is on', () => {
    const template = read('deploy/helm/magnet/templates/ingress.yaml');
    expect(template).toMatch(
      /\{\{-\s*if \.Values\.ingress\.tls\.enabled\s*\}\}\s*annotations:\s*traefik\.ingress\.kubernetes\.io\/router\.entrypoints: websecure\s*\{\{-\s*end\s*\}\}/,
    );
  });

  it('the Caddyfile sends HSTS from the common block', () => {
    const caddy = read('deploy/proxy/Caddyfile');
    const common = /\(common\) \{[\s\S]*?\n\}\n/.exec(caddy)?.[0] ?? '';
    expect(common).toContain(
      'header Strict-Transport-Security "max-age=31536000; includeSubDomains"',
    );
  });

  describe.skipIf(!helmAvailable)('helm template (needs helm and `deploy/ci/helm-deps.sh`)', () => {
    it('SaaS: the app Ingress is routed on websecure only', () => {
      expect(annotations(...SAAS)[ENTRYPOINTS]).toBe('websecure');
    });

    it('without ingress TLS the Ingress keeps the controller default entrypoints', () => {
      const plain = annotations(
        ...SAAS,
        '--set',
        'ingress.tls.enabled=false',
        '--set',
        'keycloak.externalUrl=https://sso.example.com/auth',
      );
      expect(plain[ENTRYPOINTS]).toBeUndefined();
    });
  });
});
