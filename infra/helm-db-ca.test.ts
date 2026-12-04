import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

/**
 * PQC-5e: opt-in database CA for the Helm chart. `database.tls.caSecret` (a Secret with key ca.crt) is mounted
 * read-only at /var/run/magnet/db-ca/ca.crt in every service that reads DATABASE_URL from secretEnv, in the migrate
 * Job and in the db-bootstrap Job (which also gets PGSSLMODE=verify-full and PGSSLROOTCERT). Empty (the default)
 * renders exactly what the chart rendered before. Static checks need no helm; the render checks run when helm is
 * installed (required in CI) on a copy of the chart without its subchart dependencies.
 */
const root = fileURLToPath(new URL('..', import.meta.url));
const chart = join(root, 'deploy/helm/magnet');
const read = (rel: string): string => readFileSync(join(chart, rel), 'utf8');

const CA_DIR = '/var/run/magnet/db-ca';
const CA_FILE = `${CA_DIR}/ca.crt`;

type Values = Record<string, unknown>;
type Service = { enabled?: boolean; secretEnv?: Record<string, unknown> };

const values = (): Values & { services: Record<string, Service> } =>
  parse(read('values.yaml')) as Values & { services: Record<string, Service> };

describe('database CA values (static, PQC-5e)', () => {
  const validate = () =>
    new Ajv({ allErrors: true, strict: false }).compile(
      JSON.parse(read('values.schema.json')) as object,
    );
  const withDb = (database: unknown): Values => ({ ...values(), database });

  it('is off by default', () => {
    expect(values()['database']).toEqual({ tls: { caSecret: '' } });
  });

  it('the schema accepts a Secret name, and rejects a bad name or an unknown field', () => {
    const check = validate();
    expect(check(values())).toBe(true);
    expect(check(withDb({ tls: { caSecret: 'pg-ca' } }))).toBe(true);
    expect(check(withDb({ tls: { caSecret: 'Not_DNS' } }))).toBe(false);
    expect(check(withDb({ tls: { caSecret: 'pg-ca', key: 'root.pem' } }))).toBe(false);
    expect(check(withDb({ tls: { caSecret: 'pg-ca' }, extra: 1 }))).toBe(false);
  });

  it('mounts a Secret key (never a ConfigMap), read-only, and writes no URL or Vault path', () => {
    const helpers = read('templates/_helpers.tpl');
    expect(helpers).toContain(`/var/run/magnet/db-ca`);
    const volume = helpers.match(/define "magnet\.dbCaVolume" -\}\}([\s\S]*?)\{\{- end -\}\}/);
    expect(volume?.[1]).toContain('secretName: {{ .Values.database.tls.caSecret | quote }}');
    expect(volume?.[1]).toContain('key: ca.crt');
    expect(volume?.[1]).not.toMatch(/configMap/i);
    const mount = helpers.match(/define "magnet\.dbCaVolumeMount" -\}\}([\s\S]*?)\{\{- end -\}\}/);
    expect(mount?.[1]).toContain('readOnly: true');
    for (const f of ['templates/deployment.yaml', 'templates/hooks/migrate-job.yaml']) {
      expect(read(f)).not.toMatch(/sslmode|sslrootcert/);
    }
  });
});

const helmAvailable = spawnSync('helm', ['version', '--short'], { encoding: 'utf8' }).status === 0;
const helmRequired = process.env['CI'] === 'true';

describe.skipIf(!helmAvailable && !helmRequired)('Helm render of the database CA (PQC-5e)', () => {
  let dir = '';
  let strippedDir = '';

  /** A copy of the chart without subchart dependencies (all disabled in the renders below). */
  const copyChart = (): string => {
    const d = mkdtempSync(join(tmpdir(), 'magnet-chart-'));
    cpSync(chart, d, { recursive: true });
    const chartYaml = readFileSync(join(d, 'Chart.yaml'), 'utf8');
    writeFileSync(join(d, 'Chart.yaml'), chartYaml.slice(0, chartYaml.indexOf('dependencies:')));
    rmSync(join(d, 'Chart.lock'), { force: true });
    return d;
  };

  beforeAll(() => {
    if (helmRequired && !helmAvailable) throw new Error('helm is required in CI');
    dir = copyChart();
    // The same chart with every PQC-5e block cut out of the Job and Deployment templates: what main renders.
    strippedDir = copyChart();
    for (const f of [
      'templates/deployment.yaml',
      'templates/hooks/migrate-job.yaml',
      'templates/hooks/db-bootstrap-job.yaml',
    ]) {
      const text = readFileSync(join(strippedDir, f), 'utf8');
      writeFileSync(
        join(strippedDir, f),
        text.replace(
          /\n *\{\{- if include "magnet\.dbCa(?:Client|On)"[^\n]*\}\}[\s\S]*?\{\{- end \}\}/g,
          '',
        ),
      );
    }
  });
  afterAll(() => {
    for (const d of [dir, strippedDir]) if (d) rmSync(d, { recursive: true, force: true });
  });

  // The SaaS overlay (NODE_ENV=production) with the in-cluster extras off, plus the bootstrap Job.
  const render = (chartDir: string, ...extra: string[]) =>
    spawnSync(
      'helm',
      [
        'template',
        'magnet',
        chartDir,
        '-f',
        join(chartDir, 'values-saas.yaml'),
        ...[
          'temporal.server.image.tag=ci',
          'global.requireDigest=false',
          'global.imageTag=ci',
          'temporal.enabled=false',
          'keycloak.enabled=false',
          'spire.enabled=false',
          'keycloak.externalUrl=https://kc.example.com',
          'ingress.host=app.example.com',
          'temporalTls.allowPlaintext=true',
          'dbBootstrap.enabled=true',
        ].flatMap((s) => ['--set', s]),
        ...extra.flatMap((s) => ['--set', s]),
      ],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    );

  const docs = (out: string, kind: string): string[] =>
    out.split(/^---$/m).filter((d) => new RegExp(`^kind: ${kind}$`, 'm').test(d));
  const named = (out: string, kind: string, name: string): string =>
    docs(out, kind).find((d) => new RegExp(`^  name: ${name}$`, 'm').test(d)) ?? '';
  const mounts = (doc: string): number =>
    doc.match(new RegExp(`mountPath: ${CA_DIR}$`, 'gm'))?.length ?? 0;

  it('with caSecret empty the render is byte-identical to the chart without the PQC-5e blocks (main)', () => {
    const now = render(dir);
    const main = render(strippedDir);
    expect(now.status, now.stderr).toBe(0);
    expect(main.status, main.stderr).toBe(0);
    expect(now.stdout.length).toBeGreaterThan(50_000);
    expect(now.stdout).toBe(main.stdout);
    expect(now.stdout).not.toMatch(/db-ca|PGSSL/);
    expect(render(dir, 'database.tls.caSecret=').stdout).toBe(main.stdout);
  });

  it('with caSecret set, mounts the key read-only in every DATABASE_URL service and in both hook Jobs', () => {
    const out = render(dir, 'database.tls.caSecret=pg-ca');
    expect(out.status, out.stderr).toBe(0);
    const dbServices = Object.entries(values().services).filter(
      ([, s]) => s.enabled && s.secretEnv && 'DATABASE_URL' in s.secretEnv,
    );
    expect(dbServices.length).toBeGreaterThan(5);
    for (const [name] of dbServices) {
      const d = named(out.stdout, 'Deployment', name);
      expect(d, name).toContain(
        `- name: db-ca\n              mountPath: ${CA_DIR}\n              readOnly: true`,
      );
      expect(d, name).toMatch(
        /- name: db-ca\n\s+secret:\n\s+secretName: "pg-ca"\n\s+items:\n\s+- key: ca.crt\n\s+path: ca.crt/,
      );
      expect(mounts(d), name).toBe(1);
    }
    const migrate = named(out.stdout, 'Job', 'magnet-migrate');
    const bootstrap = named(out.stdout, 'Job', 'magnet-db-bootstrap');
    expect(mounts(migrate)).toBe(1);
    expect(mounts(bootstrap)).toBe(1);
    // Count every mount in the whole render: one per DATABASE_URL service plus the two Jobs, and nowhere else.
    expect(mounts(out.stdout)).toBe(dbServices.length + 2);
    expect(out.stdout.match(/- name: db-ca$/gm)).toHaveLength((dbServices.length + 2) * 2);
  });

  it('with caSecret set, only db-bootstrap gets PGSSLMODE=verify-full and PGSSLROOTCERT', () => {
    const out = render(dir, 'database.tls.caSecret=pg-ca');
    expect(out.status, out.stderr).toBe(0);
    const bootstrap = named(out.stdout, 'Job', 'magnet-db-bootstrap');
    expect(bootstrap).toContain('- name: PGSSLMODE\n              value: verify-full');
    expect(bootstrap).toContain(`- name: PGSSLROOTCERT\n              value: "${CA_FILE}"`);
    expect(out.stdout.match(/PGSSLMODE/g)).toHaveLength(1);
    expect(out.stdout.match(/PGSSLROOTCERT/g)).toHaveLength(1);
    // The chart does not write a connection URL or a Vault path for this.
    expect(out.stdout).not.toMatch(/sslmode=|sslrootcert=/);
  });

  it('with caSecret set, services without DATABASE_URL get no mount', () => {
    const out = render(dir, 'database.tls.caSecret=pg-ca');
    const withoutDb = Object.entries(values().services).filter(
      ([, s]) => s.enabled && !(s.secretEnv && 'DATABASE_URL' in s.secretEnv),
    );
    expect(withoutDb.length).toBeGreaterThan(0);
    for (const [name] of withoutDb) {
      expect(named(out.stdout, 'Deployment', name), name).not.toContain('db-ca');
    }
  });

  it('rejects a Secret name that is not a DNS name', () => {
    const out = render(dir, 'database.tls.caSecret=Not_DNS');
    expect(out.status).not.toBe(0);
    expect(out.stderr).toContain('caSecret');
  });
});
