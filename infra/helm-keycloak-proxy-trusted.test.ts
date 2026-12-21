import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse, parseAllDocuments } from 'yaml';

const root = fileURLToPath(new URL('..', import.meta.url));
const chart = join(root, 'deploy/helm/magnet');

const helmAvailable =
  spawnSync('helm', ['version', '--short'], { encoding: 'utf8' }).status === 0 &&
  existsSync(join(chart, 'charts'));
const helmRequired = process.env['CI'] === 'true';

const SAAS = [
  '-f',
  join(chart, 'values-saas.yaml'),
  '--set',
  'temporal.server.image.tag=ci',
  '--set',
  'global.requireDigest=false',
];
const SELFHOST_PLAIN = [
  '-f',
  join(chart, 'values-selfhost.yaml'),
  '--set',
  'temporal.server.image.tag=ci',
  '--set',
  'global.requireDigest=false',
  '--set-string',
  'services.platform-api.env.OIDC_ALLOW_INSECURE_HTTP=1',
  '--set-string',
  'services.event-ingestion.env.OIDC_ALLOW_INSECURE_HTTP=1',
  '--set-string',
  'services.policy-guard.env.OIDC_ALLOW_INSECURE_HTTP=1',
];

type Doc = { kind?: string; metadata?: { name?: string }; data?: Record<string, string> };

function render(args: string[], showOnly?: string): { status: number; out: string; err: string } {
  const res = spawnSync(
    'helm',
    [
      'template',
      'magnet',
      chart,
      '--namespace',
      'magnet',
      ...(showOnly ? ['--show-only', showOnly] : []),
      ...args,
    ],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  return { status: res.status ?? 1, out: res.stdout, err: res.stderr };
}

function hostnameMap(args: string[]): Doc | undefined {
  const res = render(args);
  if (res.status !== 0) throw new Error(res.err);
  return (
    parseAllDocuments(res.out)
      .map((d) => d.toJS() as Doc | null)
      .find((d) => d?.kind === 'ConfigMap' && d.metadata?.name === 'magnet-keycloak-hostname') ??
    undefined
  );
}

describe.skipIf(!helmAvailable && !helmRequired)(
  'Keycloak hostname and proxy settings (needs helm)',
  () => {
    it('renders nothing when there is no public URL and no setting', () => {
      const res = render(SELFHOST_PLAIN, 'templates/keycloak-hostname-configmap.yaml');
      expect(res.status).not.toBe(0);
      expect(res.err).toMatch(/could not find template/);
    });

    it('renders KC_PROXY_TRUSTED_ADDRESSES only when keycloak.proxyTrustedAddresses is set', () => {
      expect(hostnameMap(SAAS)?.data).not.toHaveProperty('KC_PROXY_TRUSTED_ADDRESSES');
      const set = hostnameMap([
        ...SAAS,
        '--set-string',
        'keycloak.proxyTrustedAddresses=10.42.0.0/16\\, fd00::/8',
      ]);
      expect(set?.data?.['KC_PROXY_TRUSTED_ADDRESSES']).toBe('10.42.0.0/16, fd00::/8');
      expect(set?.data?.['KC_HOSTNAME']).toBe('https://app.magnet.example/auth');
      expect(set?.data).not.toHaveProperty('KC_HOSTNAME_ADMIN');
    });

    it('renders KC_PROXY_TRUSTED_ADDRESSES alone when there is no public URL', () => {
      const res = render(
        [...SELFHOST_PLAIN, '--set-string', 'keycloak.proxyTrustedAddresses=10.0.0.1'],
        'templates/keycloak-hostname-configmap.yaml',
      );
      expect(res.status, res.err).toBe(0);
      const cm = parse(res.out) as Doc;
      expect(cm.data).toEqual({ KC_PROXY_TRUSTED_ADDRESSES: '10.0.0.1' });
    });

    it.each([
      'not-an-ip',
      '10.0.0.0/33',
      '300.1.1.1',
      '10.0.0.1/16/8',
      '10.0.0.1,,10.0.0.2',
      'fd00::/129',
      '*',
      '0.0.0.0/0 evil',
    ])('refuses the trusted address list %j', (list) => {
      const res = render(
        [...SAAS, '--set-string', `keycloak.proxyTrustedAddresses=${list.replaceAll(',', '\\,')}`],
        'templates/keycloak-hostname-configmap.yaml',
      );
      expect(res.status).not.toBe(0);
      expect(res.err).toMatch(/proxyTrustedAddresses/);
    });

    it('refuses a public URL that is not a full http(s) URL even without hostnameAdmin', () => {
      const res = render(
        [...SAAS, '--set', 'keycloak.externalUrl=https://u@sso.example.com/auth'],
        'templates/keycloak-hostname-configmap.yaml',
      );
      expect(res.status).not.toBe(0);
      expect(res.err).toMatch(/must be a full http\(s\) URL/);
    });
  },
);
