import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse, parseAllDocuments } from 'yaml';

/**
 * #919/#933: the URL the keycloak-realm-security hook Job uses to reach Keycloak (KC_URL) comes from one
 * value, realmSecurity.keycloakUrl, so it can be switched to https once Keycloak serves TLS in the cluster.
 * Renders only; nothing here talks to a Keycloak.
 */
const root = fileURLToPath(new URL('..', import.meta.url));
const chart = join(root, 'deploy/helm/magnet');
const read = (rel: string): string => readFileSync(join(root, rel), 'utf8');

const helmAvailable =
  spawnSync('helm', ['version', '--short'], { encoding: 'utf8' }).status === 0 &&
  existsSync(join(chart, 'charts'));
const helmRequired = process.env['CI'] === 'true';

const JOB = 'templates/hooks/keycloak-realm-security-job.yaml';
// keycloak.externalUrl is https: with NODE_ENV=production the chart refuses an http OIDC issuer (#905).
const SELFHOST = [
  '-f',
  join(chart, 'values-selfhost.yaml'),
  '--set',
  'temporal.server.image.tag=ci',
  '--set',
  'global.requireDigest=false',
  '--set',
  'keycloak.externalUrl=https://sso.example.com/auth',
];

type Job = {
  kind?: string;
  spec?: { template?: { spec?: { containers?: { env?: { name: string; value?: string }[] }[] } } };
};

function render(args: string[]): { status: number; out: string; err: string } {
  const res = spawnSync(
    'helm',
    ['template', 'magnet', chart, '--namespace', 'magnet', '--show-only', JOB, ...args],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  return { status: res.status ?? 1, out: res.stdout, err: res.stderr };
}

function kcUrl(args: string[]): string | undefined {
  const res = render(args);
  if (res.status !== 0) throw new Error(res.err);
  const job = parseAllDocuments(res.out)
    .map((d) => d.toJS() as Job | null)
    .find((d) => d?.kind === 'Job');
  return job?.spec?.template?.spec?.containers?.[0]?.env?.find((e) => e.name === 'KC_URL')?.value;
}

describe('static wiring (no helm needed)', () => {
  const values = parse(read('deploy/helm/magnet/values.yaml')) as {
    realmSecurity: { keycloakUrl: string };
  };
  const schema = JSON.parse(read('deploy/helm/magnet/values.schema.json')) as {
    properties: {
      realmSecurity: { properties: Record<string, { type: string; pattern?: string }> };
    };
  };
  const rule = schema.properties.realmSecurity.properties['keycloakUrl'];

  it('defaults realmSecurity.keycloakUrl to empty (the in-cluster http URL)', () => {
    expect(values.realmSecurity.keycloakUrl).toBe('');
  });

  it('takes KC_URL from that one value in the Job template and hard-codes no URL in the env', () => {
    const job = read(`deploy/helm/magnet/${JOB}`);
    expect(job).toContain('.Values.realmSecurity.keycloakUrl');
    expect(job).toMatch(/- name: KC_URL\n\s+value: \{\{ \$kcUrl \| quote \}\}/);
  });

  it('the schema allows empty or a plain http(s) URL and refuses anything else', () => {
    expect(rule?.type).toBe('string');
    const re = new RegExp(rule?.pattern ?? '(?!)');
    for (const ok of [
      '',
      'http://keycloak-http/auth',
      'https://keycloak.magnet.svc:8443/auth',
      'https://kc/auth/',
    ]) {
      expect(re.test(ok), ok).toBe(true);
    }
    for (const bad of [
      'keycloak-http/auth',
      'ftp://kc/auth',
      'https://user:pw@kc/auth',
      'https://kc/auth?x=1',
      'https://kc/auth#frag',
      'https://kc /auth',
      'https://',
    ]) {
      expect(re.test(bad), bad).toBe(false);
    }
  });

  it('the chart README names the value to change', () => {
    const readme = read('deploy/helm/magnet/README.md');
    expect(readme).toContain('realmSecurity.keycloakUrl');
    expect(readme).toContain('Keycloak TLS listener and the https hook');
  });
});

describe.skipIf(!helmAvailable && !helmRequired)('rendered hook Job (needs helm)', () => {
  it('defaults KC_URL to the in-cluster http Service with the relative path', () => {
    expect(kcUrl(SELFHOST)).toBe('http://keycloak-http/auth');
  });

  it('follows keycloak.fullnameOverride and keycloak.http.relativePath when the value is empty', () => {
    expect(
      kcUrl([
        ...SELFHOST,
        '--set',
        'keycloak.fullnameOverride=sso',
        '--set',
        'keycloak.http.relativePath=/kc',
      ]),
    ).toBe('http://sso-http/kc');
  });

  it('uses realmSecurity.keycloakUrl as given, minus one trailing slash', () => {
    expect(
      kcUrl([...SELFHOST, '--set', 'realmSecurity.keycloakUrl=https://keycloak.magnet.svc/auth']),
    ).toBe('https://keycloak.magnet.svc/auth');
    expect(
      kcUrl([...SELFHOST, '--set', 'realmSecurity.keycloakUrl=https://keycloak.magnet.svc/auth/']),
    ).toBe('https://keycloak.magnet.svc/auth');
  });

  it('refuses a URL with credentials or a query at schema validation', () => {
    for (const bad of ['https://u:p@kc/auth', 'https://kc/auth?x=1', 'kc/auth']) {
      expect(
        render([...SELFHOST, '--set', `realmSecurity.keycloakUrl=${bad}`]).status,
        bad,
      ).not.toBe(0);
    }
  });
});
