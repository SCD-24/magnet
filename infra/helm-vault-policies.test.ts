import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv';
import { describe, expect, it } from 'vitest';
import { parse, parseAllDocuments } from 'yaml';

/**
 * #819 (ADR 0002), Helm slice: per-service Vault policies ship with the chart and an opt-in render check
 * refuses one VAULT_TOKEN shared by two services. The static part needs no helm; the render part runs
 * when helm and the built chart dependencies are present (required in CI). Nothing here talks to a Vault.
 */
const root = fileURLToPath(new URL('..', import.meta.url));
const chart = join(root, 'deploy/helm/magnet');
const read = (rel: string): string => readFileSync(join(root, rel), 'utf8');

const SERVICES = ['egress-proxy', 'model-gateway', 'oauth-broker'];
const TEMPLATE = 'templates/vault-policies.yaml';

const helmAvailable =
  spawnSync('helm', ['version', '--short'], { encoding: 'utf8' }).status === 0 &&
  existsSync(join(chart, 'charts'));
const helmRequired = process.env['CI'] === 'true';

type Svc = { enabled?: boolean; secretEnv?: Record<string, { path: string; key: string }> };
const values = parse(read('deploy/helm/magnet/values.yaml')) as {
  vaultPolicies?: { enabled?: boolean };
  services: Record<string, Svc>;
};

describe('static wiring (no helm needed)', () => {
  it('ships exactly the Compose policies, byte for byte', () => {
    const shipped = readdirSync(join(chart, 'files/vault-policies')).sort();
    expect(shipped).toEqual(SERVICES.map((s) => `${s}.hcl`));
    for (const s of SERVICES) {
      expect(read(`deploy/helm/magnet/files/vault-policies/${s}.hcl`)).toBe(
        read(`infra/vault/policies/${s}.hcl`),
      );
    }
  });

  it('ships a policy for every service that reads VAULT_TOKEN, and nothing else', () => {
    const readers = Object.entries(values.services)
      .filter(([, s]) => s.secretEnv && 'VAULT_TOKEN' in s.secretEnv)
      .map(([n]) => n)
      .sort();
    expect(readers).toEqual(SERVICES);
  });

  it('gives each VAULT_TOKEN reader its own Vault entry magnet/<svc>/vault', () => {
    for (const s of SERVICES) {
      expect(values.services[s]?.secretEnv?.['VAULT_TOKEN']).toEqual({
        path: `magnet/${s}/vault`,
        key: 'token',
      });
    }
  });

  it('documents how an old shared token is revoked, and the chart itself issues or revokes nothing', () => {
    expect(existsSync(join(root, 'infra/vault/helm-issue-tokens.sh'))).toBe(true);
    const readme = read('deploy/helm/magnet/README.md');
    expect(readme).toContain('infra/vault/helm-issue-tokens.sh issue');
    expect(readme).toContain('infra/vault/helm-issue-tokens.sh revoke-previous');
    expect(readme).toContain('VAULT_OLD_SHARED_TOKEN');
    expect(read('docs/release-notes.md')).toContain(
      '## Helm: retiring a shared Vault token (#819)',
    );
    // No template or hook may carry a Vault admin credential or call the Vault API: the chart stays token-free.
    const templates = join(chart, 'templates');
    const files = [templates, join(templates, 'hooks')].flatMap((dir) =>
      readdirSync(dir)
        .filter((f) => f.endsWith('.yaml') || f.endsWith('.tpl'))
        .map((f) => join(dir, f)),
    );
    for (const f of files) {
      expect(readFileSync(f, 'utf8'), f).not.toMatch(
        /vault (token|policy) |auth\/token|X-Vault-Token/,
      );
    }
  });

  it('is off by default and the schema allows only a boolean enabled', () => {
    expect(values.vaultPolicies).toEqual({ enabled: false });
    const schema = JSON.parse(read('deploy/helm/magnet/values.schema.json')) as object;
    const validate = new Ajv({ allErrors: true, strict: false }).compile(schema);
    const withVp = (vp: unknown): boolean => validate({ ...values, vaultPolicies: vp });
    expect(withVp({ enabled: true })).toBe(true);
    expect(withVp({ enabled: 'yes' })).toBe(false);
    expect(withVp({ enabled: true, extra: 1 })).toBe(false);
  });

  it('gates the whole template on vaultPolicies.enabled and reads policies from files/vault-policies', () => {
    const t = read(`deploy/helm/magnet/${TEMPLATE}`);
    const body = t.replace(/\{\{-? \/\*[\s\S]*?\*\/ -?\}\}/, '').trim();
    expect(
      body.startsWith('{{- $vp := default dict .Values.vaultPolicies }}\n{{- if $vp.enabled }}'),
    ).toBe(true);
    expect(body.endsWith('{{- end }}')).toBe(true);
    expect(t).toContain('files/vault-policies/%s.hcl');
    expect(t).not.toMatch(/kind:\s*Secret\b/);
  });
});

function render(args: string[]): { status: number; out: string; err: string } {
  const res = spawnSync('helm', ['template', 'magnet', chart, '--namespace', 'magnet', ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return { status: res.status ?? 1, out: res.stdout, err: res.stderr };
}

type Doc = { kind?: string; metadata?: { name?: string }; data?: Record<string, string> };
const docs = (out: string): Doc[] =>
  parseAllDocuments(out)
    .map((d) => d.toJS() as Doc | null)
    .filter((d): d is Doc => d !== null);

describe.skipIf(!helmAvailable && !helmRequired)('helm template', () => {
  it('default values render no vault-policies ConfigMap', () => {
    const res = render([]);
    expect(res.status, res.err).toBe(0);
    expect(docs(res.out).some((d) => d.metadata?.name?.endsWith('-vault-policies'))).toBe(false);
  });

  it('enabled renders the three policies, identical to infra/vault/policies', () => {
    const res = render(['--show-only', TEMPLATE, '--set', 'vaultPolicies.enabled=true']);
    expect(res.status, res.err).toBe(0);
    const cm = docs(res.out).find((d) => d.kind === 'ConfigMap');
    expect(cm?.metadata?.name).toBe('magnet-vault-policies');
    expect(Object.keys(cm?.data ?? {}).sort()).toEqual(SERVICES.map((s) => `magnet-${s}.hcl`));
    for (const s of SERVICES) {
      expect(cm?.data?.[`magnet-${s}.hcl`]?.trim()).toBe(
        read(`infra/vault/policies/${s}.hcl`).trim(),
      );
    }
  });

  it('enabled fails when two services share one VAULT_TOKEN entry', () => {
    const res = render([
      '--set',
      'vaultPolicies.enabled=true',
      '--set',
      'services.egress-proxy.secretEnv.VAULT_TOKEN.path=magnet/model-gateway/vault',
    ]);
    expect(res.status).not.toBe(0);
    expect(res.err).toMatch(
      /read VAULT_TOKEN from the same Vault entry magnet\/model-gateway\/vault/,
    );
  });

  it('enabled fails when a service without a shipped policy reads VAULT_TOKEN', () => {
    const res = render([
      '--set',
      'vaultPolicies.enabled=true',
      '--set',
      'services.platform-api.secretEnv.VAULT_TOKEN.path=magnet/platform-api/vault',
      '--set',
      'services.platform-api.secretEnv.VAULT_TOKEN.key=token',
    ]);
    expect(res.status).not.toBe(0);
    expect(res.err).toMatch(
      /service platform-api reads VAULT_TOKEN but the chart ships no Vault policy/,
    );
  });

  it('disabled ignores a shared token (default render unchanged)', () => {
    const res = render([
      '--set',
      'services.egress-proxy.secretEnv.VAULT_TOKEN.path=magnet/model-gateway/vault',
    ]);
    expect(res.status, res.err).toBe(0);
  });
});
