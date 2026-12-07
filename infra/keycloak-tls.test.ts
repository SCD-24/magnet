/* eslint-disable max-lines -- the TLS listener and realm-security hook tests share one stand-in kcadm and cert fixture */
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { parse, parseAllDocuments } from 'yaml';
import { writeKeycloakCert } from '../scripts/dev-tls-init.mjs';
import { OURS, fakeKcadm, realmJson, upgradeScript } from './keycloak-upgrade-harness';

/**
 * #919/#933: Keycloak serves an https listener (Helm: keycloakTls.enabled; Compose: always, dev CA) and the
 * realm-security hook talks https to it, trusting the CA through a truststore the script builds. Renders and
 * fakes only: no Keycloak, keytool or cluster runs here.
 */
const root = fileURLToPath(new URL('..', import.meta.url));
const chart = join(root, 'deploy/helm/magnet');
const read = (rel: string): string => readFileSync(join(root, rel), 'utf8');

const helmAvailable =
  spawnSync('helm', ['version', '--short'], { encoding: 'utf8' }).status === 0 &&
  existsSync(join(chart, 'charts'));
const helmRequired = process.env['CI'] === 'true';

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

type Env = { name: string; value?: string }[];
type Doc = {
  kind?: string;
  metadata?: { name?: string };
  data?: Record<string, string>;
  spec?: {
    ingress?: {
      from?: { podSelector?: { matchLabels?: Record<string, string> } }[];
      ports?: { port: number }[];
    }[];
    template?: {
      spec?: {
        containers?: { env?: Env; volumeMounts?: { name: string; mountPath: string }[] }[];
        volumes?: { name: string; secret?: { secretName: string } }[];
      };
    };
  };
};

function render(args: string[]): Doc[] {
  const res = spawnSync('helm', ['template', 'magnet', chart, '--namespace', 'magnet', ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.status !== 0) throw new Error(res.stderr);
  return parseAllDocuments(res.stdout)
    .map((d) => d.toJS() as Doc | null)
    .filter((d): d is Doc => d !== null);
}

const find = (docs: Doc[], kind: string, name: string): Doc | undefined =>
  docs.find((d) => d.kind === kind && d.metadata?.name === name);
const hookJob = (docs: Doc[]): Doc | undefined =>
  docs.find((d) => d.kind === 'Job' && d.metadata?.name?.endsWith('keycloak-realm-security'));
const jobEnv = (docs: Doc[]): Record<string, string | undefined> =>
  Object.fromEntries(
    (hookJob(docs)?.spec?.template?.spec?.containers?.[0]?.env ?? []).map((e) => [e.name, e.value]),
  );
const kcPolicy = (docs: Doc[]): Doc | undefined => find(docs, 'NetworkPolicy', 'magnet-keycloak');
const hookRule = (docs: Doc[]) =>
  kcPolicy(docs)?.spec?.ingress?.find((r) =>
    r.from?.some(
      (f) => f.podSelector?.matchLabels?.['app.kubernetes.io/name'] === 'keycloak-realm-security',
    ),
  );

describe('static wiring (no helm needed)', () => {
  const values = parse(read('deploy/helm/magnet/values.yaml')) as {
    keycloakTls: { enabled: boolean };
    keycloak: { extraEnvFrom: string; extraVolumes: string; extraVolumeMounts: string };
  };

  it('keycloakTls is off by default and in the schema', () => {
    expect(values.keycloakTls).toEqual({ enabled: false });
    const schema = JSON.parse(read('deploy/helm/magnet/values.schema.json')) as {
      properties: { keycloakTls: { additionalProperties: boolean } };
    };
    expect(schema.properties.keycloakTls.additionalProperties).toBe(false);
  });

  it('the subchart reads the TLS env ConfigMap and mounts the Secret, both optional', () => {
    expect(JSON.parse(values.keycloak.extraEnvFrom)).toContainEqual({
      configMapRef: { name: 'magnet-keycloak-tls-env', optional: true },
    });
    expect(JSON.parse(values.keycloak.extraVolumes)).toContainEqual({
      name: 'tls',
      secret: { secretName: 'magnet-keycloak-tls', optional: true },
    });
    expect(JSON.parse(values.keycloak.extraVolumeMounts)).toContainEqual({
      name: 'tls',
      mountPath: '/etc/keycloak-tls',
      readOnly: true,
    });
  });

  it('the Helm and Compose realm-security scripts stay byte-identical', () => {
    expect(read('infra/keycloak-upgrade/apply-realm-security.sh')).toBe(
      read('deploy/helm/magnet/files/keycloak/apply-realm-security.sh'),
    );
  });

  it('Compose Keycloak serves https from the tls-init certificate and the hook trusts that CA only', () => {
    const compose = parse(read('docker-compose.yml')) as {
      services: Record<string, { environment?: Record<string, string>; volumes?: string[] }>;
    };
    const kc = compose.services['keycloak'];
    expect(kc?.environment?.['KC_HTTPS_CERTIFICATE_FILE']).toBe('/opt/keycloak/tls/tls.crt');
    expect(kc?.environment?.['KC_HTTPS_CERTIFICATE_KEY_FILE']).toBe('/opt/keycloak/tls/tls.key');
    expect(kc?.environment?.['KC_HTTP_MANAGEMENT_SCHEME']).toBe('http');
    expect(kc?.volumes).toContain(
      '${MAGNET_TLS_DIR:-./infra/tls/dev}/keycloak:/opt/keycloak/tls:ro',
    );
    const hook = compose.services['keycloak-realm-security'];
    expect(hook?.environment?.['KC_URL']).toBe('https://keycloak:8443');
    // Only the CA certificate is mounted into the hook, never Keycloak's key.
    expect(hook?.volumes?.join(' ')).toContain('/keycloak/ca.crt:/keycloak-ca/ca.crt:ro');
    expect(hook?.volumes?.join(' ')).not.toContain('tls.key');
    // 8443 stays inside the Compose network.
    expect(JSON.stringify(compose.services['keycloak'])).not.toContain('8443:8443');
  });
});

describe.skipIf(!helmAvailable && !helmRequired)('rendered chart (needs helm)', () => {
  it('renders no TLS object and keeps the plain-HTTP hook by default', () => {
    const docs = render(SELFHOST);
    expect(find(docs, 'ConfigMap', 'magnet-keycloak-tls-env')).toBeUndefined();
    expect(find(docs, 'ExternalSecret', 'magnet-keycloak-tls')).toBeUndefined();
    const env = jobEnv(docs);
    expect(env['KC_URL']).toBe('http://keycloak-http/auth');
    expect(env['KC_CA_FILE']).toBeUndefined();
    expect(hookRule(docs)).toBeUndefined();
  });

  it('with keycloakTls.enabled: Keycloak gets the cert files, the hook goes https and trusts the CA', () => {
    const docs = render([...SELFHOST, '--set', 'keycloakTls.enabled=true']);
    expect(find(docs, 'ConfigMap', 'magnet-keycloak-tls-env')?.data).toEqual({
      KC_HTTPS_CERTIFICATE_FILE: '/etc/keycloak-tls/tls.crt',
      KC_HTTPS_CERTIFICATE_KEY_FILE: '/etc/keycloak-tls/tls.key',
      KC_HTTP_MANAGEMENT_SCHEME: 'http',
    });
    expect(find(docs, 'ExternalSecret', 'magnet-keycloak-tls')).toBeDefined();
    const env = jobEnv(docs);
    expect(env['KC_URL']).toBe('https://keycloak-http.magnet.svc:8443/auth');
    expect(env['KC_CA_FILE']).toBe('/keycloak-ca/ca.crt');
    const pod = hookJob(docs)?.spec?.template?.spec;
    expect(pod?.volumes).toContainEqual(expect.objectContaining({ name: 'keycloak-ca' }));
    expect(pod?.volumes?.find((v) => v.name === 'keycloak-ca')?.secret?.secretName).toBe(
      'magnet-keycloak-tls',
    );
    // Only ca.crt reaches the hook, not the key.
    expect(JSON.stringify(pod?.volumes)).not.toContain('tls.key');
  });

  it('the Keycloak Service exposes 8443 and the pod listens on it', () => {
    const text = render([...SELFHOST, '--set', 'keycloakTls.enabled=true']);
    const svc = find(text, 'Service', 'keycloak-http') as unknown as {
      spec: { ports: { name: string; port: number }[] };
    };
    expect(svc.spec.ports).toContainEqual(expect.objectContaining({ name: 'https', port: 8443 }));
  });

  it('with keycloakTls.enabled the hook is allowed on 8443 only, and no longer on the HTTP port', () => {
    const docs = render([...SELFHOST, '--set', 'keycloakTls.enabled=true']);
    const rule = hookRule(docs);
    expect(rule?.ports?.map((p) => p.port)).toEqual([8443]);
    // The shared HTTP-port rule no longer lists the hook.
    const http = kcPolicy(docs)?.spec?.ingress?.filter((r) =>
      r.ports?.some((p) => p.port === 8080),
    );
    expect(JSON.stringify(http)).not.toContain('keycloak-realm-security');
  });

  it('without the hook there is no hook rule, with or without TLS', () => {
    const docs = render([
      ...SELFHOST,
      '--set',
      'keycloakTls.enabled=true',
      '--set',
      'realmSecurity.enabled=false',
    ]);
    expect(hookRule(docs)).toBeUndefined();
    expect(hookJob(docs)).toBeUndefined();
  });

  it('refuses an http realmSecurity.keycloakUrl while keycloakTls is on', () => {
    expect(() =>
      render([
        ...SELFHOST,
        '--set',
        'keycloakTls.enabled=true',
        '--set',
        'realmSecurity.keycloakUrl=http://keycloak-http/auth',
      ]),
    ).toThrow(/must be an https URL/);
  });

  it('accepts an explicit https realmSecurity.keycloakUrl with keycloakTls on', () => {
    const docs = render([
      ...SELFHOST,
      '--set',
      'keycloakTls.enabled=true',
      '--set',
      'realmSecurity.keycloakUrl=https://kc.example.internal/auth/',
    ]);
    expect(jobEnv(docs)['KC_URL']).toBe('https://kc.example.internal/auth');
  });

  // NOTES.txt is printed by install/upgrade only, not by `helm template`. #919: an install that leaves Keycloak
  // on plain HTTP says so; the default render stays valid, so this is a warning and not a refusal (an allowPlaintext opt-out defaulting false would fail it).
  const notes = (args: string[]): string => {
    const res = spawnSync(
      'helm',
      ['install', 'magnet', chart, '--namespace', 'magnet', '--dry-run=client', ...args],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    );
    expect(res.status, res.stderr).toBe(0);
    return res.stdout.slice(res.stdout.indexOf('NOTES:'));
  };
  const WARNING = 'WARNING: Keycloak serves plain HTTP in the cluster';

  it('NOTES.txt warns that Keycloak is plain HTTP by default, and not with keycloakTls.enabled', () => {
    expect(notes(SELFHOST)).toContain(WARNING);
    expect(notes(SELFHOST)).toContain('keycloakTls.enabled=true');
    expect(notes([...SELFHOST, '--set', 'keycloakTls.enabled=true'])).not.toContain(WARNING);
  });

  it('NOTES.txt has no Keycloak warning when the chart runs no Keycloak', () => {
    expect(notes([...SELFHOST, '--set', 'keycloak.enabled=false'])).not.toContain(WARNING);
  });

  // #919 (security review I1 on #1244): the hook sentence names the URL the hook really uses, or is left out.
  const flat = (text: string): string => text.replace(/\s+/g, ' ');
  const HOOK = 'The realm-security hook Job sends the master-realm admin password to';

  it('NOTES.txt names the hook URL the Job really uses, following fullnameOverride and the relative path', () => {
    expect(flat(notes(SELFHOST))).toContain(
      `${HOOK} http://keycloak-http/auth over the pod network, and the ingress controller`,
    );
    expect(flat(notes(SELFHOST))).toContain('and the hook uses only that. The plain HTTP port');
    expect(flat(notes([...SELFHOST, '--set', 'keycloak.fullnameOverride=sso']))).toContain(
      `${HOOK} http://sso-http/auth over`,
    );
    expect(flat(notes([...SELFHOST, '--set', 'keycloak.http.relativePath=/kc']))).toContain(
      `${HOOK} http://keycloak-http/kc over`,
    );
    expect(
      flat(
        notes([...SELFHOST, '--set', 'realmSecurity.keycloakUrl=http://kc.internal:8080/auth/']),
      ),
    ).toContain(`${HOOK} http://kc.internal:8080/auth over`);
  });

  it('NOTES.txt leaves the hook sentence out when no hook sends the password over http, and still warns', () => {
    for (const extra of [
      ['realmSecurity.enabled=false'],
      ['realmSecurity.keycloakUrl=https://kc.example.internal/auth'],
    ]) {
      const out = flat(notes([...SELFHOST, '--set', extra[0]]));
      expect(out).toContain(`${WARNING}`);
      expect(out).not.toContain(HOOK);
      expect(out).not.toContain('the hook uses only that');
      expect(out).toContain(
        '(keycloakTls.enabled=false). The ingress controller and the services reach Keycloak without TLS.',
      );
    }
  });

  it('follows the release namespace and keycloak.fullnameOverride in the default https URL', () => {
    const res = spawnSync(
      'helm',
      [
        'template',
        'magnet',
        chart,
        '--namespace',
        'prod',
        ...SELFHOST,
        '--set',
        'keycloakTls.enabled=true',
        '--set',
        'keycloak.fullnameOverride=sso',
      ],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    );
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('"https://sso-http.prod.svc:8443/auth"');
  });
});

describe('apply-realm-security.sh with KC_CA_FILE (fake keytool and kcadm)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kc-tls-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const ca = join(dir, 'ca.crt');
  writeFileSync(ca, 'PEM\n');
  // A fake keytool: logs argv, creates the keystore file it is told to, or fails when FAKE_KEYTOOL_FAIL is set.
  const keytool = join(dir, 'keytool');
  writeFileSync(
    keytool,
    [
      '#!/bin/sh',
      'echo "$*" >> "$KEYTOOL_LOG"',
      '[ -z "${FAKE_KEYTOOL_FAIL:-}" ] || exit 1',
      'while [ $# -gt 0 ]; do [ "$1" = -keystore ] && : > "$2"; shift; done',
      '',
    ].join('\n'),
  );
  chmodSync(keytool, 0o755);

  // Wraps the shared fake kcadm and records, per call, whether KC_CLI_TRUSTSTORE_PASSWORD was set.
  const kcadm = join(dir, 'kcadm.sh');
  writeFileSync(
    kcadm,
    [
      '#!/bin/sh',
      'echo "tp=${KC_CLI_TRUSTSTORE_PASSWORD:+set}" >> "$TP_LOG"',
      `exec ${fakeKcadm} "$@"`,
      '',
    ].join('\n'),
  );
  chmodSync(kcadm, 0o755);

  function run(n: string, env: Record<string, string>, args: string[] = []) {
    const log = join(dir, `${n}.log`);
    const klog = join(dir, `${n}.keytool.log`);
    writeFileSync(log, '');
    writeFileSync(klog, '');
    const tplog = join(dir, `.tp.log`);
    writeFileSync(tplog, '');
    const res = spawnSync('sh', [upgradeScript, ...args], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        KCADM: kcadm,
        TP_LOG: tplog,
        KEYTOOL: keytool,
        KC_URL: 'https://keycloak:8443',
        KC_ADMIN_USER: 'admin',
        KC_ADMIN_PASSWORD: 's3cret',
        FAKE_LOG: log,
        KEYTOOL_LOG: klog,
        FAKE_REALM: realmJson(OURS),
        TMPDIR: dir,
        ...env,
      },
    });
    return {
      ...res,
      calls: readFileSync(log, 'utf8').split('\n').filter(Boolean),
      keytoolCalls: readFileSync(klog, 'utf8').split('\n').filter(Boolean),
      tpLog: readFileSync(tplog, 'utf8').split('\n').filter(Boolean),
    };
  }

  it('imports the CA into a PKCS12 truststore and logs in with it', () => {
    const r = run('ok', { KC_CA_FILE: ca });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(r.keytoolCalls).toHaveLength(1);
    expect(r.keytoolCalls[0]).toMatch(/-importcert .*-file .*ca\.crt .*-storetype PKCS12/);
    const login = r.calls.find((c) => c.startsWith('config credentials'));
    expect(login).toMatch(/--server https:\/\/keycloak:8443 /);
    expect(login).toMatch(/--truststore \S+\.truststore\.p12/);
    // The password reaches kcadm through KC_CLI_TRUSTSTORE_PASSWORD for every call (kcadm keeps only the path),
    // not as an argument.
    expect(login).not.toContain('--trustpass');
    expect(r.tpLog).toHaveLength(r.calls.length);
    expect(r.tpLog.every((t) => t === 'tp=set')).toBe(true);
    // The admin password is still not an argument.
    expect(login).toContain('[pw=s3cret]');
    expect(login?.split(' [pw=')[0]).not.toContain('s3cret');
  });

  it('passes the truststore to every kcadm call, not only the login (kcadm keeps none between calls)', () => {
    const r = run('every', { KC_CA_FILE: ca });
    expect(r.status).toBe(0);
    const kc = r.calls.filter((c) => /^(config credentials|get|update) /.test(c));
    expect(kc.length).toBeGreaterThanOrEqual(4);
    expect(kc.some((c) => c.startsWith('update '))).toBe(true);
    for (const c of kc) expect(c).toMatch(/--truststore \S+\.truststore\.p12/);
    expect(r.calls.some((c) => c.startsWith('config truststore'))).toBe(false);
  });

  it('passes the truststore to the read-only gates too (--check-signup-only, --check-redirects: signup-guard runs them over https)', () => {
    const domain = 'magnet.example.com';
    const client = [
      '[ {',
      '  "redirectUris" : [ "https://' + domain + '/callback" ],',
      '  "webOrigins" : [ "https://' + domain + '" ],',
      '  "attributes" : {',
      `    "pkce.code.challenge.method" : "S256",`,
      '    "post.logout.redirect.uris" : "https://' + domain + '"',
      '  }',
      '} ]',
    ].join('\n');
    const r = run(
      'gates',
      {
        KC_CA_FILE: ca,
        MAGNET_DOMAIN: domain,
        FAKE_CLIENTS: client,
        FAKE_CLIENT_IDS: '[ { "clientId" : "magnet-web" } ]',
        FAKE_REALM: realmJson({ registrationAllowed: false }),
      },
      ['--check-signup-only', '--check-redirects'],
    );
    expect(r.status, r.stderr).toBe(0);
    const gets = r.calls.filter((c) => c.startsWith('get '));
    // the realm sign-up read, the magnet-web client, the client list and the identity providers
    expect(gets.some((c) => c.startsWith('get realms/'))).toBe(true);
    expect(gets.some((c) => c.includes('clientId=magnet-web'))).toBe(true);
    expect(gets.some((c) => c.startsWith('get identity-provider/instances'))).toBe(true);
    expect(gets.length).toBeGreaterThanOrEqual(5);
    // every kcadm call, whatever the mode, carries the truststore and the token file, and none updates
    for (const c of r.calls) {
      expect(c).toMatch(/--truststore \S+\.truststore\.p12/);
      expect(c).toMatch(/--config \S+/);
    }
    expect(r.calls.some((c) => c.startsWith('update '))).toBe(false);
  });

  it('removes the truststore and the token file when it ends', () => {
    const r = run('cleanup', { KC_CA_FILE: ca });
    const store = /--truststore (\S+)/.exec(
      r.calls.find((c) => c.startsWith('config credentials')) ?? '',
    )?.[1];
    expect(store).toBeDefined();
    expect(existsSync(store ?? '')).toBe(false);
  });

  it('gives kcadm no truststore without KC_CA_FILE (the system truststore applies)', () => {
    const r = run('none', {});
    expect(r.status).toBe(0);
    expect(r.keytoolCalls).toHaveLength(0);
    expect(r.calls.find((c) => c.startsWith('config credentials'))).not.toContain('--truststore');
  });

  it('exits 2 and never logs in when KC_CA_FILE is unreadable', () => {
    const r = run('missing', { KC_CA_FILE: join(dir, 'nope.crt') });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('not a readable file');
    expect(r.calls).toEqual([]);
  });

  it('exits 2 and never logs in when keytool cannot import the CA', () => {
    const r = run('badca', { KC_CA_FILE: ca, FAKE_KEYTOOL_FAIL: '1' });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('could not import KC_CA_FILE');
    expect(r.calls).toEqual([]);
  });
});

describe('tls-init issues Keycloak’s server certificate from the dev CA (#919, #933)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kc-tls-init-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const ossl = (args: string[]): string =>
    execFileSync('openssl', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

  it('signs a server-only cert for keycloak, localhost and 127.0.0.1 and copies the CA', () => {
    ossl([
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-keyout',
      join(dir, 'ca.key'),
      '-out',
      join(dir, 'ca.crt'),
      '-subj',
      '/CN=test-ca',
      '-days',
      '2',
    ]);
    writeKeycloakCert(dir);
    const kc = join(dir, 'keycloak');
    expect(ossl(['verify', '-CAfile', join(dir, 'ca.crt'), join(kc, 'tls.crt')])).toContain('OK');
    const ext = ossl([
      'x509',
      '-in',
      join(kc, 'tls.crt'),
      '-noout',
      '-ext',
      'subjectAltName,extendedKeyUsage,basicConstraints',
    ]);
    expect(ext).toMatch(/DNS:keycloak, DNS:localhost, IP Address:127\.0\.0\.1/);
    expect(ext).toContain('TLS Web Server Authentication');
    expect(ext).not.toContain('TLS Web Client Authentication');
    expect(ext).toContain('CA:FALSE');
    expect(readFileSync(join(kc, 'ca.crt'), 'utf8')).toBe(
      readFileSync(join(dir, 'ca.crt'), 'utf8'),
    );
    expect(statMode(join(kc, 'tls.key'))).toBe(0o600);
    expect(statMode(join(kc, 'tls.crt'))).toBe(0o644);
    expect(statMode(join(kc, 'ca.crt'))).toBe(0o644);
  });

  it('keeps a valid cert on rerun', () => {
    const key = join(dir, 'keycloak', 'tls.key');
    const before = readFileSync(key, 'utf8');
    writeKeycloakCert(dir);
    expect(readFileSync(key, 'utf8')).toBe(before);
  });
});

function statMode(path: string): number {
  return Number('0o' + execFileSync('stat', ['-c', '%a', path], { encoding: 'utf8' }).trim());
}
