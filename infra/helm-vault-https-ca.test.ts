import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

/**
 * #819 follow-ups: (L1) the chart refuses an http:// Vault address when a service runs with
 * NODE_ENV=production; (L2) an optional CA ConfigMap (`secrets.vaultCaConfigMap`) is mounted in the three
 * Vault clients and wired to VAULT_CACERT (Rust) or NODE_EXTRA_CA_CERTS (model-gateway, Node).
 * Static checks need no helm. The render checks run when helm is installed (required in CI); they render a
 * copy of the chart without its subchart dependencies (all disabled below), so `helm dependency build`
 * is not needed.
 */
const root = fileURLToPath(new URL('..', import.meta.url));
const chart = join(root, 'deploy/helm/magnet');
const read = (rel: string): string => readFileSync(join(chart, rel), 'utf8');

const CA_PATH = '/var/run/magnet/vault-ca/ca.pem';

describe('Vault CA and https values (static, #819)', () => {
  const validate = () =>
    new Ajv({ allErrors: true, strict: false }).compile(
      JSON.parse(read('values.schema.json')) as object,
    );
  const values = () => parse(read('values.yaml')) as Record<string, Record<string, unknown>>;
  const withSecrets = (secrets: Record<string, unknown>) => {
    const v = values();
    v['secrets'] = { ...v['secrets'], ...secrets };
    return v;
  };

  it('the CA is off by default and the key defaults to ca.crt', () => {
    expect(values()['secrets']).toMatchObject({ vaultCaConfigMap: '', vaultCaKey: 'ca.crt' });
  });

  it('the schema accepts a ConfigMap name and key, and rejects a bad name or key', () => {
    const check = validate();
    expect(check(values())).toBe(true);
    expect(check(withSecrets({ vaultCaConfigMap: 'vault-ca', vaultCaKey: 'root.pem' }))).toBe(true);
    expect(check(withSecrets({ vaultCaConfigMap: 'Not_DNS' }))).toBe(false);
    expect(check(withSecrets({ vaultCaConfigMap: 'vault-ca', vaultCaKey: '' }))).toBe(false);
    expect(check(withSecrets({ vaultCaConfigMap: 'vault-ca', vaultCaKey: 'a/b' }))).toBe(false);
  });

  it('the mount is a ConfigMap (never a Secret), read-only, and only for Vault clients', () => {
    const deployment = read('templates/deployment.yaml');
    const mount = deployment.match(
      /include "magnet\.vaultCaClient" \$ctx \}\}\n\s+- name: vault-ca\n([\s\S]*?)\{\{- end \}\}/,
    );
    expect(mount?.[1]).toContain('readOnly: true');
    expect(mount?.[1]).toContain('mountPath: {{ include "magnet.vaultCaMountPath" . }}');
    const volume = deployment.match(/- name: vault-ca\n\s+configMap:\n([\s\S]*?)\{\{- end \}\}/);
    expect(volume?.[1]).toContain('name: {{ $.Values.secrets.vaultCaConfigMap | quote }}');
    expect(read('templates/_helpers.tpl')).toContain(CA_PATH);
    expect(read('templates/_helpers.tpl')).toContain(
      'hasKey (default dict .svc.secretEnv) "VAULT_TOKEN"',
    );
  });

  it('the production https check exists and does not name a plain-HTTP default', () => {
    const tpl = read('templates/validate-vault-addr.yaml');
    expect(tpl).toContain('hasPrefix "https://"');
    expect(tpl).toContain('"production"');
    expect(tpl).not.toMatch(/http:\/\/vault/);
  });
});

const helmAvailable = spawnSync('helm', ['version', '--short'], { encoding: 'utf8' }).status === 0;
const helmRequired = process.env['CI'] === 'true';

describe.skipIf(!helmAvailable && !helmRequired)('Helm render of Vault https and CA (#819)', () => {
  let dir = '';

  beforeAll(() => {
    if (helmRequired && !helmAvailable) throw new Error('helm is required in CI');
    dir = mkdtempSync(join(tmpdir(), 'magnet-chart-'));
    cpSync(chart, dir, { recursive: true });
    const chartYaml = readFileSync(join(dir, 'Chart.yaml'), 'utf8');
    writeFileSync(join(dir, 'Chart.yaml'), chartYaml.slice(0, chartYaml.indexOf('dependencies:')));
    rmSync(join(dir, 'Chart.lock'), { force: true });
  });
  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  // The SaaS overlay (NODE_ENV=production) with the in-cluster extras off and https OIDC.
  const render = (...extra: string[]) =>
    spawnSync(
      'helm',
      [
        'template',
        'magnet',
        dir,
        '-f',
        join(dir, 'values-saas.yaml'),
        '--set',
        'temporal.server.image.tag=ci',
        ...['global.requireDigest=false', 'global.imageTag=ci', 'temporal.enabled=false'].flatMap(
          (s) => ['--set', s],
        ),
        ...[
          'keycloak.enabled=false',
          'spire.enabled=false',
          'keycloak.externalUrl=https://kc.example.com',
          'ingress.host=app.example.com',
          'temporalTls.allowPlaintext=true',
        ].flatMap((s) => ['--set', s]),
        ...extra.flatMap((s) => ['--set', s]),
      ],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    );

  /** The rendered Deployment document of one service. */
  const deployment = (out: string, name: string): string =>
    out
      .split(/^---$/m)
      .find((d) => /^kind: Deployment$/m.test(d) && new RegExp(`^  name: ${name}$`, 'm').test(d)) ??
    '';

  it('L1: refuses an http:// secrets.vaultAddr in production, naming the value', () => {
    const out = render('secrets.vaultAddr=http://vault:8200');
    expect(out.status).not.toBe(0);
    expect(out.stderr).toMatch(/secrets\.vaultAddr is "http:\/\/vault:8200".*https:\/\//s);
    const upper = render('secrets.vaultAddr=HTTP://vault:8200');
    expect(upper.status).not.toBe(0);
  });

  it('L1: refuses a per-service http:// VAULT_ADDR in production', () => {
    const out = render('secrets.vaultAddr=', 'services.egress-proxy.env.VAULT_ADDR=http://v:8200');
    expect(out.status).not.toBe(0);
    expect(out.stderr).toMatch(/VAULT_ADDR of service egress-proxy renders as "http:\/\/v:8200"/);
  });

  it('L1: accepts the deploy workflow override --set secrets.vaultAddr=<https URL> and the default', () => {
    const wf = render('secrets.vaultAddr=https://vault.example.com:8200');
    expect(wf.status, wf.stderr).toBe(0);
    for (const svc of ['model-gateway', 'oauth-broker', 'egress-proxy']) {
      expect(deployment(wf.stdout, svc), svc).toContain('value: "https://vault.example.com:8200"');
    }
    const def = render();
    expect(def.status, def.stderr).toBe(0);
    expect(def.stdout).not.toMatch(/vault:8200/);
  });

  it('L1: still allows http:// when no service runs with NODE_ENV=production (kind smoke)', () => {
    const out = spawnSync(
      'helm',
      [
        'template',
        'magnet',
        dir,
        '-f',
        join(dir, 'ci/kind-values.yaml'),
        '--set',
        'secrets.vaultAddr=http://vault:8200',
        '--set',
        'temporal.enabled=false',
        '--set',
        'keycloak.enabled=false',
        '--set',
        'spire.enabled=false',
      ],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    );
    expect(out.status, out.stderr).toBe(0);
  });

  it('L2: renders no CA env or mount by default', () => {
    const out = render();
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).not.toContain(CA_PATH);
    expect(out.stdout).not.toContain('name: vault-ca');
  });

  it('L2: mounts the CA ConfigMap and sets VAULT_CACERT / NODE_EXTRA_CA_CERTS only in the Vault clients', () => {
    const out = render('secrets.vaultCaConfigMap=corp-vault-ca', 'secrets.vaultCaKey=root.pem');
    expect(out.status, out.stderr).toBe(0);
    for (const [svc, env] of [
      ['egress-proxy', 'VAULT_CACERT'],
      ['oauth-broker', 'VAULT_CACERT'],
      ['model-gateway', 'NODE_EXTRA_CA_CERTS'],
    ] as const) {
      const d = deployment(out.stdout, svc);
      expect(d, svc).toContain(`- name: ${env}\n              value: "${CA_PATH}"`);
      expect(d, svc).toContain(
        `mountPath: ${CA_PATH}\n              subPath: ca.pem\n              readOnly: true`,
      );
      expect(d, svc).toMatch(
        /- name: vault-ca\n\s+configMap:\n\s+name: "corp-vault-ca"\n\s+items:\n\s+- key: "root.pem"\n\s+path: ca.pem/,
      );
    }
    expect(deployment(out.stdout, 'platform-api')).not.toContain('vault-ca');
    // The Rust clients must not get Node's variable and the reverse.
    expect(deployment(out.stdout, 'egress-proxy')).not.toContain('NODE_EXTRA_CA_CERTS');
    expect(deployment(out.stdout, 'model-gateway')).not.toContain('VAULT_CACERT');
  });

  it('L2: an explicit VAULT_CACERT in a service env wins over the chart value', () => {
    const out = render(
      'secrets.vaultCaConfigMap=corp-vault-ca',
      'services.oauth-broker.env.VAULT_CACERT=/etc/ssl/own.pem',
    );
    expect(out.status, out.stderr).toBe(0);
    const d = deployment(out.stdout, 'oauth-broker');
    expect(d).toContain('value: "/etc/ssl/own.pem"');
    expect(d.match(/- name: VAULT_CACERT/g)).toHaveLength(1);
  });

  it('L2: rejects a ConfigMap name that is not a DNS name', () => {
    const out = render('secrets.vaultCaConfigMap=Not_DNS');
    expect(out.status).not.toBe(0);
    expect(out.stderr).toContain('vaultCaConfigMap');
  });
});
