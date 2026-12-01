import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { parseAllDocuments } from 'yaml';

/**
 * #1025 (follow-up of #946): a pre-install/pre-upgrade Job checks that each Temporal client certificate carries
 * exactly one URI SAN spiffe://<trust domain>/<service> before the enforce-mode authorizer denies it silently.
 */
const root = fileURLToPath(new URL('..', import.meta.url));
const chart = join(root, 'deploy/helm/magnet');
const script = join(chart, 'files/temporal/check-client-sans.mjs');
const CLIENTS = ['agent-runtime', 'agent-worker', 'policy-guard', 'task-scheduler'];

const has = (cmd: string, args: string[]) => spawnSync(cmd, args).status === 0;
const hasOpenssl = has('openssl', ['version']);
const helmAvailable = has('helm', ['version', '--short']) && existsSync(join(chart, 'charts'));

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(!hasOpenssl)('check-client-sans.mjs (real openssl certificates)', () => {
  /** Self-signed leaf with the given subjectAltName extension text ('' = no SAN extension). */
  function cert(dir: string, service: string, san: string): void {
    const args = ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1'];
    args.push('-nodes', '-days', '2', '-subj', `/CN=${service}`);
    args.push('-keyout', join(dir, `${service}.key`), '-out', join(dir, `${service}.crt`));
    if (san) args.push('-addext', `subjectAltName=${san}`);
    const res = spawnSync('openssl', args, { encoding: 'utf8' });
    expect(res.status, res.stderr).toBe(0);
  }
  const good = (service: string, domain = 'magnet.local') => `URI:spiffe://${domain}/${service}`;

  function run(dir: string, domain: string, services: string[] = CLIENTS) {
    const res = spawnSync(process.execPath, [script, domain, ...services], {
      encoding: 'utf8',
      env: { ...process.env, CERT_DIR: dir },
    });
    return { status: res.status, out: res.stdout, err: res.stderr };
  }

  function fixture(overrides: Record<string, string | null> = {}): string {
    const dir = mkdtempSync(join(tmpdir(), 'san-check-'));
    dirs.push(dir);
    for (const s of CLIENTS) {
      const san = s in overrides ? overrides[s] : good(s);
      if (san !== null) cert(dir, s, san ?? '');
    }
    return dir;
  }

  it('passes when every client has exactly its own SPIFFE URI SAN (DNS SANs next to it are fine)', () => {
    const dir = fixture({
      'agent-worker': `${good('agent-worker')},DNS:agent-worker,IP:127.0.0.1`,
    });
    const res = run(dir, 'magnet.local');
    expect(res.status, res.err).toBe(0);
    expect(res.out).toContain('ok');
  });

  it('fails and names a certificate without a SAN extension', () => {
    const res = run(fixture({ 'policy-guard': '' }), 'magnet.local');
    expect(res.status).toBe(1);
    expect(res.err).toMatch(/policy-guard: 0 URI SANs/);
    expect(res.err).not.toMatch(/agent-runtime:/);
  });

  it('fails on a DNS-only SAN, two URI SANs, another service and another trust domain', () => {
    const dir = fixture({
      'agent-runtime': 'DNS:agent-runtime',
      'agent-worker': `${good('agent-worker')},URI:spiffe://magnet.local/extra`,
      'policy-guard': good('task-scheduler'),
      'task-scheduler': good('task-scheduler', 'other.example'),
    });
    const res = run(dir, 'magnet.local');
    expect(res.status).toBe(1);
    expect(res.err).toMatch(/agent-runtime: 0 URI SANs/);
    expect(res.err).toMatch(/agent-worker: 2 URI SANs/);
    expect(res.err).toMatch(
      /policy-guard: URI SAN is spiffe:\/\/magnet\.local\/task-scheduler, need spiffe:\/\/magnet\.local\/policy-guard/,
    );
    expect(res.err).toMatch(/task-scheduler: URI SAN is spiffe:\/\/other\.example\/task-scheduler/);
  });

  it('honours the configured trust domain', () => {
    const dir = fixture(Object.fromEntries(CLIENTS.map((s) => [s, good(s, 'corp.example')])));
    expect(run(dir, 'corp.example').status).toBe(0);
    expect(run(dir, 'magnet.local').status).toBe(1);
  });

  it('fails on a missing or unparsable file, without printing certificate content', () => {
    const dir = fixture({ 'task-scheduler': null });
    writeFileSync(join(dir, 'agent-worker.crt'), 'not a certificate');
    const res = run(dir, 'magnet.local');
    expect(res.status).toBe(1);
    expect(res.err).toMatch(/task-scheduler: tls.crt is missing or not a certificate/);
    expect(res.err).toMatch(/agent-worker: tls.crt is missing or not a certificate/);
    expect(res.err).not.toContain('not a certificate\n');
  });

  it('exits 2 on a usage error', () => {
    expect(run(fixture(), '', []).status).toBe(2);
  });
});

describe.skipIf(!helmAvailable)(
  'temporal client SAN pre-upgrade Job (needs helm and chart dependencies)',
  () => {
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
    const HTTPS_ISSUER = ['--set', 'keycloak.externalUrl=https://sso.example.com/auth'];
    const MODE = 'MAGNET_TEMPORAL_AUTHZ_MODE';

    interface Doc {
      kind?: string;
      metadata?: { name?: string; annotations?: Record<string, string> };
      spec?: {
        data?: { remoteRef?: { key?: string; property?: string } }[];
        template?: { spec?: { containers?: { command?: string[] }[] } };
      };
      data?: Record<string, string>;
    }
    function helm(...args: string[]) {
      const res = spawnSync(
        'helm',
        ['template', 'magnet', chart, '--namespace', 'magnet', ...args],
        {
          encoding: 'utf8',
          maxBuffer: 64 * 1024 * 1024,
        },
      );
      return { status: res.status, stdout: res.stdout, stderr: res.stderr };
    }
    function render(...args: string[]): Doc[] {
      const res = helm(...args);
      if (res.status !== 0) throw new Error(res.stderr);
      return parseAllDocuments(res.stdout)
        .map((d) => d.toJS() as Doc | null)
        .filter((d): d is Doc => d !== null);
    }
    const checkDocs = (docs: Doc[]) =>
      docs.filter((d) => d.metadata?.name?.startsWith('magnet-temporal-san-check'));

    it.each([
      ['selfhost', [...SELFHOST, ...HTTPS_ISSUER]],
      ['saas', [...SAAS, ...HTTPS_ISSUER]],
      ['kind', KIND],
    ])(
      '%s: a pre-install/pre-upgrade Job checks the four clients before the database hooks',
      (_n, args) => {
        const docs = checkDocs(render(...args));
        expect(docs.map((d) => d.kind).sort()).toEqual(['ConfigMap', 'ExternalSecret', 'Job']);
        const job = docs.find((d) => d.kind === 'Job')!;
        const ann = job.metadata?.annotations ?? {};
        expect(ann['helm.sh/hook']).toBe('pre-install,pre-upgrade');
        // after the hook ExternalSecret/ConfigMap (-20), before db-bootstrap (-10) and migrate (0)
        expect(ann['helm.sh/hook-weight']).toBe('-15');
        expect(ann['helm.sh/hook-delete-policy']).toBe('before-hook-creation,hook-succeeded');
        for (const d of docs.filter((x) => x.kind !== 'Job')) {
          expect(d.metadata?.annotations?.['helm.sh/hook']).toBe('pre-install,pre-upgrade');
          expect(d.metadata?.annotations?.['helm.sh/hook-weight']).toBe('-20');
        }
        expect(job.spec?.template?.spec?.containers?.[0]?.command).toEqual([
          'node',
          '/scripts/check-client-sans.mjs',
          'magnet.local',
          ...CLIENTS,
        ]);
        // The certificates come straight from Vault, one tls.crt per client, not from the live Secrets.
        const es = docs.find((d) => d.kind === 'ExternalSecret')!;
        expect(es.spec?.data?.map((e) => e.remoteRef)).toEqual(
          CLIENTS.map((c) => ({ key: `magnet/${c}/tls`, property: 'tls.crt' })),
        );
        expect(docs.find((d) => d.kind === 'ConfigMap')?.data?.['check-client-sans.mjs']).toContain(
          'URI SANs',
        );
      },
    );

    it('keeps every check object name within 63 chars for the longest release name, and the Job mounts the Secret the ExternalSecret makes', () => {
      const release = 'r' + 'x'.repeat(52);
      expect(release).toHaveLength(53);
      const res = spawnSync(
        'helm',
        ['template', release, chart, '--namespace', 'magnet', ...SELFHOST, ...HTTPS_ISSUER],
        { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
      );
      expect(res.status, res.stderr).toBe(0);
      const docs = parseAllDocuments(res.stdout)
        .map((d) => d.toJS() as (Doc & { spec?: { target?: { name?: string } } }) | null)
        .filter((d): d is NonNullable<typeof d> => d !== null)
        .filter((d) => d.metadata?.annotations?.['helm.sh/hook-weight'] !== undefined)
        .filter((d) => d.metadata?.name?.includes('temporal-san-check'));
      expect(docs.map((d) => d.kind).sort()).toEqual(['ConfigMap', 'ExternalSecret', 'Job']);
      for (const d of docs) expect(d.metadata?.name?.length).toBeLessThanOrEqual(63);
      const target = docs.find((d) => d.kind === 'ExternalSecret')?.spec?.target?.name;
      const job = docs.find((d) => d.kind === 'Job') as unknown as {
        spec: { template: { spec: { volumes: { secret?: { secretName: string } }[] } } };
      };
      const mounted = job.spec.template.spec.volumes.map((v) => v.secret?.secretName);
      expect(target?.length).toBeLessThanOrEqual(63);
      expect(mounted).toContain(target);
    });

    it('uses MAGNET_TEMPORAL_TRUST_DOMAIN of the frontend as the trust domain', () => {
      const docs = render(
        ...SELFHOST,
        ...HTTPS_ISSUER,
        '--set',
        `temporal.server.frontend.additionalEnv[0].name=${MODE}`,
        '--set',
        `temporal.server.frontend.additionalEnv[0].value=enforce`,
        '--set',
        'temporal.server.frontend.additionalEnv[1].name=MAGNET_TEMPORAL_TRUST_DOMAIN',
        '--set',
        'temporal.server.frontend.additionalEnv[1].value=corp.example',
      );
      const job = checkDocs(docs).find((d) => d.kind === 'Job')!;
      expect(job.spec?.template?.spec?.containers?.[0]?.command?.[2]).toBe('corp.example');
    });

    it.each([
      ['checkClientSans=false', ['--set', 'temporalAuthz.checkClientSans=false']],
      [
        'audit mode (never denies)',
        [
          '--set',
          `temporal.server.frontend.additionalEnv[0].name=${MODE}`,
          '--set',
          'temporal.server.frontend.additionalEnv[0].value=audit',
          '--set',
          'temporalAuthz.allowAudit=true',
        ],
      ],
      [
        'external Temporal (no authorizer of ours)',
        [
          '--set',
          'temporal.externalAddress=temporal.example.com:7233',
          '--set',
          'temporalTls.allowPlaintext=true',
          '--set',
          'temporalTls.enabled=false',
          '--set',
          'temporal.server.tls.frontend.enabled=false',
          '--set',
          'temporal.server.tls.internode.enabled=false',
        ],
      ],
    ])('renders no Job with %s', (_why, set) => {
      const res = helm(...SELFHOST, ...HTTPS_ISSUER, ...set);
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout).not.toContain('temporal-san-check');
    });

    it('rejects a non-boolean checkClientSans (schema)', () => {
      expect(helm(...KIND, '--set-string', 'temporalAuthz.checkClientSans=yes').status).not.toBe(0);
    });

    describe('validate-temporal-tls.yaml follows Go truthiness for a service `enabled` (subchart 1.8.0)', () => {
      const stock = (svc: string) => [
        '--set',
        `temporal.server.${svc}.image.repository=temporalio/server`,
      ];
      it('a stock image on a service that is switched off (false or 0) is not an error', () => {
        for (const off of ['false', '0']) {
          const res = helm(
            ...SELFHOST,
            ...HTTPS_ISSUER,
            ...stock('history'),
            '--set',
            `temporal.server.history.enabled=${off}`,
          );
          expect(res.status, `enabled=${off}: ${res.stderr}`).toBe(0);
        }
      });
      it('a stock image on an enabled service is still refused', () => {
        const res = helm(...SELFHOST, ...HTTPS_ISSUER, ...stock('history'));
        expect(res.status).not.toBe(0);
        expect(res.stderr).toMatch(/got "temporalio\/server" for history/);
      });
    });
  },
);
