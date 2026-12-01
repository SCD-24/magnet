import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse, parseAllDocuments } from 'yaml';

/**
 * #933: the Keycloak admin console can be served on a separate, non-public hostname
 * (keycloak.hostnameAdmin -> KC_HOSTNAME_ADMIN). Renders only; nothing here talks to a Keycloak.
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
const SELFHOST = [
  '-f',
  join(chart, 'values-selfhost.yaml'),
  '--set',
  'temporal.server.image.tag=ci',
  '--set',
  'global.requireDigest=false',
  '--set',
  'ingress.enabled=true',
  '--set',
  'ingress.host=app.example.com',
  '--set',
  'ingress.tls.enabled=true',
  '--set',
  'ingress.tls.secretName=magnet-tls',
];
const ADMIN = 'http://localhost:8080/auth';
const SET_ADMIN = ['--set', `keycloak.hostnameAdmin=${ADMIN}`];

type Doc = {
  kind?: string;
  metadata?: { name?: string };
  data?: Record<string, string>;
  spec?: { template?: { spec?: { containers?: { envFrom?: unknown[] }[] } } };
};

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

function docs(args: string[]): Doc[] {
  const res = render(args);
  if (res.status !== 0) throw new Error(res.err);
  return parseAllDocuments(res.out)
    .map((d) => d.toJS() as Doc | null)
    .filter((d): d is Doc => d !== null && typeof d === 'object');
}

const hostnameMap = (all: Doc[]): Doc | undefined =>
  all.find((d) => d.kind === 'ConfigMap' && d.metadata?.name === 'magnet-keycloak-hostname');

describe('static wiring (no helm needed)', () => {
  it('defaults keycloak.hostnameAdmin to empty and has it in the schema', () => {
    const values = parse(read('deploy/helm/magnet/values.yaml')) as {
      keycloak: { hostnameAdmin: string };
    };
    expect(values.keycloak.hostnameAdmin).toBe('');
    const schema = JSON.parse(read('deploy/helm/magnet/values.schema.json')) as {
      properties: { keycloak: { properties: Record<string, { type: string }> } };
    };
    expect(schema.properties.keycloak.properties['hostnameAdmin']?.type).toBe('string');
  });

  it('reads the hostname ConfigMap into Keycloak as an optional envFrom, next to the admin Secret', () => {
    const values = parse(read('deploy/helm/magnet/values.yaml')) as {
      keycloak: { extraEnvFrom: string };
    };
    const from = JSON.parse(values.keycloak.extraEnvFrom) as Record<string, unknown>[];
    expect(from).toContainEqual({ secretRef: { name: 'magnet-keycloak-admin' } });
    expect(from).toContainEqual({
      configMapRef: { name: 'magnet-keycloak-hostname', optional: true },
    });
  });

  it('the ConfigMap name in the template is the one the subchart values reference', () => {
    expect(read('deploy/helm/magnet/templates/keycloak-hostname-configmap.yaml')).toContain(
      'name: magnet-keycloak-hostname',
    );
  });

  it('does not hard-wire --hostname-admin in the subchart command', () => {
    // KC_HOSTNAME_ADMIN comes from the ConfigMap, where it can be validated against the public hosts.
    const values = parse(read('deploy/helm/magnet/values.yaml')) as {
      keycloak: { command: string[] };
    };
    expect(values.keycloak.command.join(' ')).not.toMatch(/hostname-admin/);
  });

  it('Compose passes KC_HOSTNAME_ADMIN through from the host .env without a default', () => {
    const compose = parse(read('docker-compose.yml')) as {
      services: { keycloak: { environment: Record<string, unknown> } };
    };
    const env = compose.services.keycloak.environment;
    expect(Object.keys(env)).toContain('KC_HOSTNAME_ADMIN');
    expect(env['KC_HOSTNAME_ADMIN'] ?? null).toBeNull();
  });

  it('.env.example documents KC_HOSTNAME_ADMIN as an optional, commented-out value', () => {
    const text = read('.env.example');
    expect(text).toMatch(/^# KC_HOSTNAME_ADMIN=http/m);
    expect(text).not.toMatch(/^KC_HOSTNAME_ADMIN=/m);
  });

  it('documents the port-forward and the master realm frontendUrl step', () => {
    const readme = read('deploy/helm/magnet/README.md');
    expect(readme).toContain('## Keycloak admin console URL');
    expect(readme).toMatch(/port-forward svc\/keycloak-http 8080:80/);
    expect(readme).toContain('attributes.frontendUrl=');
    expect(readme).toMatch(/not an access control/);
  });

  it('documents the master realm frontendUrl step for the Compose proxy install, with no password argument', () => {
    const readme = read('deploy/proxy/README.md');
    expect(readme).toContain('attributes.frontendUrl=http://localhost:8080');
    expect(readme).toContain('attributes.frontendUrl=` (empty)');
    // Keycloak prompts for the password: it must never be a command-line argument.
    expect(readme).not.toMatch(/kcadm\.sh[^\n]*--password/);
  });
});

describe.skipIf(!helmAvailable && !helmRequired)('rendered chart (needs helm)', () => {
  it('renders nothing for the hostname settings by default (SaaS, self-host, no values)', () => {
    for (const args of [SAAS, SELFHOST]) {
      expect(hostnameMap(docs(args))).toBeUndefined();
    }
  });

  it('SaaS: KC_HOSTNAME is the public ingress URL, KC_HOSTNAME_ADMIN the internal one, backchannel dynamic', () => {
    const cm = hostnameMap(docs([...SAAS, ...SET_ADMIN]));
    expect(cm?.data).toEqual({
      KC_HOSTNAME: 'https://app.magnet.example/auth',
      KC_HOSTNAME_ADMIN: ADMIN,
      KC_HOSTNAME_BACKCHANNEL_DYNAMIC: 'true',
    });
  });

  it('keycloak.externalUrl wins over the ingress host; a trailing slash is trimmed on both URLs', () => {
    const cm = hostnameMap(
      docs([
        ...SAAS,
        '--set',
        'keycloak.externalUrl=https://sso.example.com/auth/',
        '--set',
        'keycloak.hostnameAdmin=http://localhost:8080/auth/',
      ]),
    );
    expect(cm?.data?.['KC_HOSTNAME']).toBe('https://sso.example.com/auth');
    expect(cm?.data?.['KC_HOSTNAME_ADMIN']).toBe(ADMIN);
  });

  it('self-host with an ingress host and TLS renders the same settings', () => {
    const cm = hostnameMap(docs([...SELFHOST, ...SET_ADMIN]));
    expect(cm?.data?.['KC_HOSTNAME']).toBe('https://app.example.com/auth');
    expect(cm?.data?.['KC_HOSTNAME_ADMIN']).toBe(ADMIN);
  });

  it('the Keycloak StatefulSet reads that ConfigMap (optional) and the admin Secret', () => {
    const sts = docs([...SAAS, ...SET_ADMIN]).find(
      (d) => d.kind === 'StatefulSet' && d.metadata?.name === 'keycloak',
    );
    const envFrom = sts?.spec?.template?.spec?.containers?.[0]?.envFrom;
    expect(envFrom).toContainEqual({ secretRef: { name: 'magnet-keycloak-admin' } });
    expect(envFrom).toContainEqual({
      configMapRef: { name: 'magnet-keycloak-hostname', optional: true },
    });
  });

  it('the public ingress still has no route for /auth/admin or the master realm with the setting on', () => {
    const res = render([...SAAS, ...SET_ADMIN], 'templates/ingress.yaml');
    expect(res.status).toBe(0);
    const paths = (
      parseAllDocuments(res.out)
        .map(
          (d) =>
            d.toJS() as { spec?: { rules?: { http: { paths: { path: string }[] } }[] } } | null,
        )
        .find((d) => d?.spec?.rules)?.spec?.rules ?? []
    ).flatMap((r) => r.http.paths.map((p) => p.path));
    expect(paths).toContain('/auth/realms/magnet');
    expect(paths).not.toContain('/auth');
    expect(paths).not.toContain('/auth/admin');
    expect(paths).not.toContain('/auth/realms/master');
  });

  it('adds nothing to the rendered NetworkPolicy and keeps the Keycloak policy', () => {
    const base = docs(SAAS).filter((d) => d.kind === 'NetworkPolicy');
    const on = docs([...SAAS, ...SET_ADMIN]).filter((d) => d.kind === 'NetworkPolicy');
    expect(on).toEqual(base);
    expect(on.some((d) => d.metadata?.name === 'magnet-keycloak')).toBe(true);
  });

  it.each([
    [
      'the public URL',
      'keycloak.hostnameAdmin=https://app.magnet.example/auth',
      /public Keycloak URL/,
    ],
    [
      'the public host, different case and port',
      'keycloak.hostnameAdmin=https://APP.magnet.example:8443/auth',
      /also a public host/,
    ],
    [
      'the api host',
      'keycloak.hostnameAdmin=https://api.app.magnet.example/auth',
      /also a public host/,
    ],
    [
      'the events host',
      'keycloak.hostnameAdmin=https://events.app.magnet.example/auth',
      /also a public host/,
    ],
    [
      'the public host with a trailing dot',
      'keycloak.hostnameAdmin=https://app.magnet.example./auth',
      /also a public host/,
    ],
    [
      'the public host with an upper-case scheme',
      'keycloak.hostnameAdmin=HTTPS://app.magnet.example/auth',
      /public Keycloak URL|also a public host/,
    ],
    [
      'missing the /auth relative path',
      'keycloak.hostnameAdmin=http://localhost:8080',
      /relative path/,
    ],
    [
      'on a different path than the relative path',
      'keycloak.hostnameAdmin=http://localhost:8080/other',
      /relative path/,
    ],
    [
      'a path that climbs out of /auth',
      'keycloak.hostnameAdmin=http://localhost:8080/auth/../x',
      /relative path/,
    ],
    ['an IPv6 literal', 'keycloak.hostnameAdmin=http://[::1]:8080/auth', /DNS name or IPv4/],
    ['not a URL', 'keycloak.hostnameAdmin=localhost:8080', /full http\(s\) URL/],
    [
      'a URL with a query',
      'keycloak.hostnameAdmin=http://localhost:8080/auth?x=1',
      /full http\(s\) URL/,
    ],
    [
      'a URL with credentials',
      'keycloak.hostnameAdmin=http://u:p@localhost:8080/auth',
      /full http\(s\) URL/,
    ],
  ])('refuses an admin URL that is %s', (_name, setting, message) => {
    const res = render([...SAAS, '--set', setting], 'templates/keycloak-hostname-configmap.yaml');
    expect(res.status).not.toBe(0);
    expect(res.err).toMatch(message);
  });

  it('refuses an admin URL on the host of keycloak.externalUrl', () => {
    const res = render(
      [
        ...SAAS,
        '--set',
        'keycloak.externalUrl=https://sso.example.com/auth',
        '--set',
        'keycloak.hostnameAdmin=https://sso.example.com:8443/auth',
      ],
      'templates/keycloak-hostname-configmap.yaml',
    );
    expect(res.status).not.toBe(0);
    expect(res.err).toMatch(/also a public host/);
  });

  it('refuses hostnameAdmin without a public URL for KC_HOSTNAME', () => {
    const res = render(
      [
        '-f',
        join(chart, 'values-selfhost.yaml'),
        '--set',
        'temporal.server.image.tag=ci',
        '--set',
        'global.requireDigest=false',
        '--set',
        'services.platform-api.env.OIDC_ALLOW_INSECURE_HTTP="1"',
        '--set',
        'services.event-ingestion.env.OIDC_ALLOW_INSECURE_HTTP="1"',
        '--set',
        'services.policy-guard.env.OIDC_ALLOW_INSECURE_HTTP="1"',
        ...SET_ADMIN,
      ],
      'templates/keycloak-hostname-configmap.yaml',
    );
    expect(res.status).not.toBe(0);
    expect(res.err).toMatch(/needs a full public URL/);
  });

  it('renders nothing while keycloak.enabled=false, even with hostnameAdmin set', () => {
    const all = docs([
      ...SAAS,
      '--set',
      'keycloak.enabled=false',
      '--set',
      'keycloak.externalUrl=https://sso.example.com/auth',
      ...SET_ADMIN,
    ]);
    expect(all.length).toBeGreaterThan(0);
    expect(hostnameMap(all)).toBeUndefined();
  });

  it.each([
    ['an upper-case scheme', 'HTTPS://sso.example.com/auth', /public Keycloak URL/],
    ['credentials', 'https://u@sso.example.com/auth', /must be a full http\(s\) URL/],
  ])('refuses keycloak.externalUrl with %s (it becomes KC_HOSTNAME)', (_n, ext, message) => {
    const res = render(
      [
        ...SAAS,
        '--set',
        `keycloak.externalUrl=${ext}`,
        '--set',
        'keycloak.hostnameAdmin=https://sso.example.com/auth',
      ],
      'templates/keycloak-hostname-configmap.yaml',
    );
    expect(res.status).not.toBe(0);
    expect(res.err).toMatch(message);
  });

  it('NOTES.txt mentions the admin URL only when hostnameAdmin is set', () => {
    // NOTES.txt is only printed by install/upgrade, not by `helm template`.
    const notes = (args: string[]): string => {
      const res = spawnSync(
        'helm',
        ['install', 'magnet', chart, '--namespace', 'magnet', '--dry-run=client', ...args],
        { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
      );
      expect(res.status, res.stderr).toBe(0);
      return res.stdout;
    };
    expect(notes([...SAAS, ...SET_ADMIN])).toContain(
      `Keycloak advertises the admin console at ${ADMIN} (keycloak.hostnameAdmin)`,
    );
    expect(notes(SAAS)).toContain('NOTES:');
    expect(notes(SAAS)).not.toContain('Keycloak advertises the admin console');
  });
});
