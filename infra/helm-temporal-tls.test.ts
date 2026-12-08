import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse, parseAllDocuments } from 'yaml';

/**
 * #906 step 2/4: the Temporal frontend requires client certificates, every Temporal client presents
 * one, and a production release cannot render without that. Dev/kind stay plaintext.
 */
const root = fileURLToPath(new URL('..', import.meta.url));
const chart = join(root, 'deploy/helm/magnet');
const read = (rel: string): string => readFileSync(join(root, rel), 'utf8');

const helmAvailable =
  spawnSync('helm', ['version', '--short'], { encoding: 'utf8' }).status === 0 &&
  existsSync(join(chart, 'charts'));
// CI must render the chart; the no-skipped-tests gate would otherwise only notice a skip.
const helmRequired = process.env['CI'] === 'true';

const SELFHOST = [
  '-f',
  join(chart, 'values-selfhost.yaml'),
  '--set',
  'temporal.server.image.tag=ci',
];
const SAAS = [
  '-f',
  join(chart, 'values-saas.yaml'),
  '--set',
  'temporal.server.image.tag=ci',
  '--set',
  'global.requireDigest=false',
];
const KIND = ['-f', join(chart, 'ci/kind-values.yaml')];
// Production services need an https OIDC issuer (#905), unrelated to this test.
const HTTPS_ISSUER = ['--set', 'keycloak.externalUrl=https://sso.example.com/auth'];
const TLS_KEYS = ['TEMPORAL_TLS_CERT', 'TEMPORAL_TLS_KEY', 'TEMPORAL_TLS_CA'];

/** The services whose env points TEMPORAL_ADDRESS at the frontend (the manifest is the source). */
function temporalClients(): string[] {
  const manifest = parse(read('deploy/services.yaml')) as {
    services: { name: string; deploy?: { kubernetes?: unknown }; env?: Record<string, string> }[];
  };
  return manifest.services
    .filter((s) => s.deploy?.kubernetes && s.env?.TEMPORAL_ADDRESS !== undefined)
    .map((s) => s.name)
    .sort();
}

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
  spec?: {
    template?: {
      spec?: {
        containers?: { name?: string; env?: { name: string; value?: string }[] }[];
        volumes?: { name: string; secret?: { secretName: string } }[];
      };
    };
  };
};

function render(...args: string[]): Doc[] {
  const res = helm(...args);
  if (res.status !== 0) throw new Error(res.stderr);
  return parseAllDocuments(res.stdout)
    .map((d) => d.toJS() as Doc | null)
    .filter((d): d is Doc => d !== null);
}

/** Env of each service Deployment's first container, by Deployment name. */
function envs(docs: Doc[]): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  for (const d of docs) {
    if (d.kind !== 'Deployment' || d.metadata?.name === undefined) continue;
    const env = d.spec?.template?.spec?.containers?.[0]?.env ?? [];
    out[d.metadata.name] = Object.fromEntries(env.map((e) => [e.name, e.value ?? '']));
  }
  return out;
}

describe('Temporal client mTLS values (#906)', () => {
  const values = parse(read('deploy/helm/magnet/values.yaml')) as {
    temporalTls: { enabled: boolean; allowPlaintext: boolean };
    temporal: {
      server: { tls: Record<string, { enabled: boolean; requireClientAuth: boolean }> };
    };
  };

  it('is off by default (dev) and never allows plaintext by default', () => {
    expect(values.temporalTls.enabled).toBe(false);
    expect(values.temporalTls.allowPlaintext).toBe(false);
    expect(values.temporal.server.tls['frontend']?.enabled).toBe(false);
    expect(values.temporal.server.tls['internode']?.enabled).toBe(false);
  });

  it('requires client auth whenever the production overlays turn the frontend TLS on', () => {
    expect(values.temporal.server.tls['frontend']?.requireClientAuth).toBe(true);
    for (const rel of ['values-saas.yaml', 'values-selfhost.yaml']) {
      const overlay = parse(read(`deploy/helm/magnet/${rel}`)) as {
        temporalTls: { enabled: boolean; allowPlaintext?: boolean };
        temporal: { server: { tls: Record<string, { enabled: boolean }> } };
      };
      expect(overlay.temporalTls.enabled, rel).toBe(true);
      expect(overlay.temporalTls.allowPlaintext, rel).toBeUndefined();
      expect(overlay.temporal.server.tls['frontend']?.enabled, rel).toBe(true);
      expect(overlay.temporal.server.tls['internode']?.enabled, rel).toBe(true);
    }
  });

  it('knows exactly four Temporal clients (a new one must get TEMPORAL_TLS_* too)', () => {
    expect(temporalClients()).toEqual([
      'agent-runtime',
      'agent-worker',
      'policy-guard',
      'task-scheduler',
    ]);
  });

  it.runIf(helmRequired)('has helm and the chart dependencies in CI', () => {
    expect(helmAvailable, 'run deploy/ci/helm-deps.sh after setup-helm').toBe(true);
  });

  describe.skipIf(!helmAvailable)('helm template (needs helm and `deploy/ci/helm-deps.sh`)', () => {
    it.each([
      ['selfhost', SELFHOST],
      ['saas', SAAS],
    ])('%s: every Temporal client gets the client certificate env', (_name, overlay) => {
      const env = envs(render(...overlay, ...HTTPS_ISSUER));
      for (const svc of temporalClients()) {
        const e = env[`magnet-${svc}`] ?? env[svc];
        expect(e, svc).toBeDefined();
        expect(e?.['TEMPORAL_TLS_CERT'], svc).toBe('/var/run/magnet/tls/tls.crt');
        expect(e?.['TEMPORAL_TLS_KEY'], svc).toBe('/var/run/magnet/tls/tls.key');
        expect(e?.['TEMPORAL_TLS_CA'], svc).toBe('/var/run/magnet/tls/bundle.pem');
        expect(e?.['TEMPORAL_TLS_SERVER_NAME'], svc).toBe('temporal-frontend');
      }
      // Services that do not talk to Temporal get none of it.
      for (const [name, e] of Object.entries(env)) {
        if (temporalClients().includes(name.replace(/^magnet-/, ''))) continue;
        for (const key of TLS_KEYS) expect(e[key], `${name} ${key}`).toBeUndefined();
      }
    });

    it('selfhost: the frontend requires client certificates, from the mounted frontend secret', () => {
      const cfg = render(
        ...SELFHOST,
        ...HTTPS_ISSUER,
        '--show-only',
        'charts/temporal/templates/server-configmap.yaml',
      );
      expect(cfg.length).toBeGreaterThan(0);
      const res = helm(
        ...SELFHOST,
        ...HTTPS_ISSUER,
        '--show-only',
        'charts/temporal/templates/server-configmap.yaml',
      );
      expect(res.stdout).toMatch(/requireClientAuth: true/);
      expect(res.stdout).toMatch(/clientCaFiles:/);
      expect(res.stdout).toMatch(/\/etc\/temporal\/tls\/frontend\/ca\.crt/);
    });

    it('selfhost: every Temporal server Deployment mounts its TLS secrets, ExternalSecrets provide them', () => {
      const docs = render(...SELFHOST, ...HTTPS_ISSUER);
      const secrets = docs.filter((d) => d.kind === 'ExternalSecret').map((d) => d.metadata?.name);
      expect(secrets).toContain('magnet-temporal-frontend-tls');
      expect(secrets).toContain('magnet-temporal-internode-tls');
      const server = docs.filter(
        (d) =>
          d.kind === 'Deployment' &&
          /^temporal-(frontend|history|matching|worker)$/.test(d.metadata?.name ?? ''),
      );
      expect(server.length).toBeGreaterThanOrEqual(4);
      for (const d of server) {
        const names = (d.spec?.template?.spec?.volumes ?? []).map((v) => v.secret?.secretName);
        expect(names, d.metadata?.name).toContain('magnet-temporal-frontend-tls');
        expect(names, d.metadata?.name).toContain('magnet-temporal-internode-tls');
      }
    });

    it('an external Temporal gets the certificate but only an explicit server name', () => {
      const ext = ['--set', 'temporal.externalAddress=temporal.example.com:7233'];
      const env = envs(render(...SELFHOST, ...HTTPS_ISSUER, ...ext));
      expect(env['task-scheduler']?.['TEMPORAL_ADDRESS']).toBe('temporal.example.com:7233');
      expect(env['task-scheduler']?.['TEMPORAL_TLS_CERT']).toBe('/var/run/magnet/tls/tls.crt');
      expect(env['task-scheduler']?.['TEMPORAL_TLS_SERVER_NAME']).toBeUndefined();
      const named = envs(
        render(
          ...SELFHOST,
          ...HTTPS_ISSUER,
          ...ext,
          '--set',
          'temporalTls.serverName=temporal.example.com',
        ),
      );
      expect(named['task-scheduler']?.['TEMPORAL_TLS_SERVER_NAME']).toBe('temporal.example.com');
    });

    it('dev defaults stay plaintext and render', () => {
      const env = envs(render());
      for (const [name, e] of Object.entries(env)) {
        for (const key of TLS_KEYS) expect(e[key], `${name} ${key}`).toBeUndefined();
      }
    });

    it('the kind overlay runs the in-cluster Temporal with mTLS and seeds what it mounts', () => {
      const docs = render(...KIND);
      const secrets = docs.filter((d) => d.kind === 'ExternalSecret').map((d) => d.metadata?.name);
      expect(secrets).toContain('magnet-temporal-frontend-tls');
      expect(secrets).toContain('magnet-temporal-internode-tls');
      const env = envs(docs);
      for (const svc of ['task-scheduler', 'agent-runtime', 'agent-worker']) {
        const e = env[`magnet-${svc}`] ?? env[svc];
        expect(e?.['TEMPORAL_ADDRESS'], svc).toBe('temporal-frontend:7233');
        for (const key of TLS_KEYS) expect(e?.[key], `${svc} ${key}`).toBeTruthy();
        expect(e?.['TEMPORAL_TLS_SERVER_NAME'], svc).toBe('temporal-frontend');
      }
      const frontend = docs.find(
        (d) => d.kind === 'Deployment' && d.metadata?.name === 'temporal-frontend',
      );
      const volumes = (frontend?.spec?.template?.spec?.volumes ?? []).map(
        (v) => v.secret?.secretName,
      );
      expect(volumes).toContain('magnet-temporal-frontend-tls');
    });

    it('seed-vault.sh plans a certificate for each Temporal TLS section the kind overlay enables', () => {
      const script = read('deploy/ci/seed-vault.sh');
      const plan = /node --input-type=module - <<'JS'\n([\s\S]*?)\nJS\n/.exec(script)?.[1];
      expect(plan).toBeDefined();
      const res = spawnSync(process.execPath, ['--input-type=module', '-e', plan ?? ''], {
        cwd: root,
        encoding: 'utf8',
      });
      expect(res.status, res.stderr).toBe(0);
      const rows = res.stdout.split('\n');
      expect(rows).toContain('magnet/temporal/frontend-tls\t-\ttemporal-tls:temporal-frontend');
      expect(rows).toContain('magnet/temporal/internode-tls\t-\ttemporal-tls:temporal-internode');
      // The seeded keys are the ones the chart's ExternalSecrets read.
      const body = /temporal-tls:\*\) [^\n]*\n([\s\S]*?);;/.exec(script)?.[1] ?? '';
      for (const key of ['tls.crt', 'tls.key', 'ca.crt']) {
        expect(body).toContain(`put "$path" ${key} `);
      }
      expect(body).toContain('mask "$(cat "$work/$svc.key")"');
    });

    it('check-temporal-tls.sh drops the client certificate the admin-tools pod presets from its refusal checks', () => {
      // The admin-tools env carries the internode client certificate (same CA as the frontend trusts):
      // a "no certificate" call that inherits it would present it and the frontend would rightly answer.
      const preset = Object.keys(envs(render(...KIND))['temporal-admintools'] ?? {}).filter((k) =>
        k.startsWith('TEMPORAL_TLS_CLIENT_'),
      );
      expect(preset).toEqual(
        expect.arrayContaining(['TEMPORAL_TLS_CLIENT_CERT_PATH', 'TEMPORAL_TLS_CLIENT_KEY_PATH']),
      );
      const script = read('deploy/ci/check-temporal-tls.sh');
      const refusals = [
        ...script.matchAll(
          /if out=\$\(([\s\S]*?)\); then\n\s*echo "::error::the Temporal frontend answered/g,
        ),
      ].map((m) => m[1] ?? '');
      expect(refusals).toHaveLength(2); // without a certificate, plaintext
      for (const cmd of refusals) {
        for (const key of preset) expect(cmd, key).toContain(`-u ${key} `);
      }
    });

    describe('production without TLS fails the render (chart test: TLS required in production)', () => {
      it('refuses a production release with temporalTls.enabled=false', () => {
        const res = helm(...SELFHOST, ...HTTPS_ISSUER, '--set', 'temporalTls.enabled=false');
        expect(res.status).not.toBe(0);
        expect(res.stderr).toMatch(/#906/);
      });

      it('refuses a production release with the frontend TLS off', () => {
        const res = helm(
          ...SELFHOST,
          ...HTTPS_ISSUER,
          '--set',
          'temporalTls.enabled=false',
          '--set',
          'temporal.server.tls.frontend.enabled=false',
          '--set',
          'temporal.server.tls.internode.enabled=false',
        );
        expect(res.status).not.toBe(0);
        expect(res.stderr).toMatch(/production/);
      });

      it.each([
        [
          'client auth off',
          'temporal.server.tls.frontend.requireClientAuth=false',
          /requireClientAuth/,
        ],
        ['internode off', 'temporal.server.tls.internode.enabled=false', /internode/],
        ['frontend off', 'temporal.server.tls.frontend.enabled=false', /frontend/],
        ['NetworkPolicy off', 'networkPolicy.temporalFrontend.enabled=false', /networkPolicy/],
      ])('refuses a production release with %s', (_why, set, message) => {
        const res = helm(...SELFHOST, ...HTTPS_ISSUER, '--set', set);
        expect(res.status).not.toBe(0);
        expect(res.stderr).toMatch(message);
      });

      it.each([
        [
          'a server.config.tls override',
          'temporal.server.config.tls.frontend.server.requireClientAuth=false',
          /config\.tls/,
        ],
        [
          'internode client auth off',
          'temporal.server.tls.internode.requireClientAuth=false',
          /internode/,
        ],
      ])('refuses %s', (_why, set, message) => {
        const res = helm(...SELFHOST, ...HTTPS_ISSUER, '--set', set);
        expect(res.status).not.toBe(0);
        expect(res.stderr).toMatch(message);
      });

      it('refuses an empty TEMPORAL_TLS_* env and a Temporal client without mtls', () => {
        const empty = helm(
          ...SELFHOST,
          ...HTTPS_ISSUER,
          '--set-string',
          'services.task-scheduler.env.TEMPORAL_TLS_CA=',
        );
        expect(empty.status).not.toBe(0);
        expect(empty.stderr).toMatch(/empty value/);
        const none = helm(
          ...SELFHOST,
          ...HTTPS_ISSUER,
          '--set-json',
          'services.task-scheduler.mtls=null',
        );
        expect(none.status).not.toBe(0);
        expect(none.stderr).toMatch(/mtls/);
        const ext = helm(
          ...SELFHOST,
          ...HTTPS_ISSUER,
          '--set',
          'temporal.externalAddress=t.example.com:7233',
          '--set',
          'temporalTls.enabled=false',
          '--set',
          'temporal.server.tls.frontend.enabled=false',
          '--set',
          'temporal.server.tls.internode.enabled=false',
          '--set-json',
          'services.task-scheduler.mtls=null',
        );
        expect(ext.status).not.toBe(0);
        expect(ext.stderr).toMatch(/production/);
      });

      it('refuses the SaaS overlay without TLS too', () => {
        const res = helm(...SAAS, ...HTTPS_ISSUER, '--set', 'temporalTls.enabled=false');
        expect(res.status).not.toBe(0);
      });

      it('allowPlaintext=true is the explicit, visible opt-out', () => {
        const res = helm(
          ...SELFHOST,
          ...HTTPS_ISSUER,
          '--set',
          'temporalTls.enabled=false',
          '--set',
          'temporalTls.allowPlaintext=true',
          '--set',
          'temporal.server.tls.frontend.enabled=false',
          '--set',
          'temporal.server.tls.internode.enabled=false',
        );
        expect(res.status, res.stderr).toBe(0);
      });

      it('refuses clients that would speak plaintext to a TLS frontend', () => {
        const res = helm(...KIND, '--set', 'temporalTls.enabled=false');
        expect(res.status).not.toBe(0);
        expect(res.stderr).toMatch(/temporalTls\.enabled=true/);
      });

      it('rejects unknown temporalTls keys (schema)', () => {
        expect(helm(...KIND, '--set', 'temporalTls.enable=true').status).not.toBe(0);
      });
    });
  });
});
