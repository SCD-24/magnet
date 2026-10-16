import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { scanRendered } from '../scripts/check-rendered-secrets.mjs';

const script = fileURLToPath(new URL('../scripts/check-rendered-secrets.mjs', import.meta.url));

const rules = (rendered: string, roots?: string[]): string[] =>
  scanRendered(rendered, roots).map((f) => f.rule);

const envDoc = (name: string, value: string): string =>
  `kind: Deployment\nspec:\n  containers:\n    - env:\n        - name: ${name}\n          value: ${value}\n`;

const cleanExternalSecret = [
  'apiVersion: external-secrets.io/v1beta1',
  'kind: ExternalSecret',
  'metadata:',
  '  name: magnet-platform-api-env',
  'spec:',
  '  secretStoreRef:',
  '    kind: ClusterSecretStore',
  '    name: vault-backend',
  '  data:',
  '    - secretKey: DATABASE_URL',
  '      remoteRef:',
  '        key: magnet/platform-api/db',
  '        property: database_url',
  '---',
  'kind: Deployment',
  'spec:',
  '  containers:',
  '    - env:',
  '        - name: DATABASE_URL',
  '          valueFrom:',
  '            secretKeyRef:',
  '              name: magnet-platform-api-env',
  '              key: DATABASE_URL',
  '        - name: GUARD_TLS_KEY',
  '          value: "/var/run/magnet/tls/tls.key"',
  '        - name: ANTHROPIC_SECRET_PATH',
  '          value: secret/llm/anthropic',
  '',
].join('\n');

const secretDoc = 'kind: Secret\nmetadata:\n  name: x\ndata:\n  a: Yg==\n';
const pemDoc = `data: |\n  ${'-----'}BEGIN PRIVATE KEY${'-----'}\n`;

const offenders: [string, string, string][] = [
  ['Secret object', 'Secret object with data', secretDoc],
  ['PEM block', 'PEM block', pemDoc],
  ['AWS key', 'AWS access key', `value: ${'AKIA'}${'ABCDEFGHIJKLMNOP'}`],
  ['sk-ant key', 'sk-ant-', `value: ${'sk-'}${'ant-api03-abc'}`],
  ['sk key', 'API key (sk-)', `value: ${'sk-'}${'abcdefghijklmnopqrstuvwx'}`],
  ['ghp token', 'GitHub token', `value: ${'ghp_'}${'a'.repeat(30)}`],
  ['github_pat token', 'GitHub token', `value: ${'github_pat_'}11ABC`],
  ['JWT', 'JWT-like token', `value: ${'eyJ'}hbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkw.sig`],
  ['password env', 'literal env value for DB_PASSWORD', envDoc('DB_PASSWORD', 'hunter2')],
  ['literal token env', 'literal env value for API_TOKEN', envDoc('API_TOKEN', '"abc"')],
  ['URL credentials', 'URL with credentials', 'value: postgres://app:hunter2@db:5432/x'],
  ['URL password only', 'URL with credentials', 'value: redis://:hunter2@redis:6379/0'],
  ['path outside mount roots', 'literal env value for API_TOKEN', envDoc('API_TOKEN', '/opt/tok')],
];

describe('check-rendered-secrets', () => {
  it('passes a clean ExternalSecret + Deployment with valueFrom and file-path env', () => {
    expect(scanRendered(cleanExternalSecret)).toEqual([]);
  });

  it.each(offenders)('catches %s', (_label, rule, doc) => {
    expect(rules(doc).some((found) => found.includes(rule))).toBe(true);
  });

  it('exempts sensitive env paths under system or chart mount roots only', () => {
    expect(rules(envDoc('API_TOKEN', '/etc/tok'))).toEqual([]);
    expect(rules(envDoc('API_TOKEN', '/mnt/x/tok'), ['/mnt/x'])).toEqual([]);
    expect(rules(envDoc('API_TOKEN', '/mnt/xy/tok'), ['/mnt/x'])).toHaveLength(1);
  });

  it('ignores a Secret-free doc that only mentions secretKeyRef', () => {
    expect(scanRendered('kind: ConfigMap\ndata:\n  a: b\n')).toEqual([]);
  });

  it('exits 1 on the CLI when findings exist', () => {
    const result = spawnSync(process.execPath, [script], { input: secretDoc, encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Secret object with data');
  });
});
