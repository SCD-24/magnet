import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

/**
 * #819 (infosec plan, item 9b): the Helm chart defaults to Vault's TLS listener 8210 and has no plain
 * `http://vault:8200` default left. Static checks need no helm; the render check runs when helm and the
 * built chart dependencies are present (required in CI).
 */
const root = fileURLToPath(new URL('..', import.meta.url));
const chart = join(root, 'deploy/helm/magnet');
const read = (rel: string): string => readFileSync(join(root, rel), 'utf8');

const SERVICES = ['egress-proxy', 'model-gateway', 'oauth-broker'];
const DEFAULT = 'https://vault:8210';

type Values = {
  secrets: { vaultAddr: string };
  services: Record<string, { env?: Record<string, string> }>;
};

describe('production.env Vault wording (#819)', () => {
  it('says Vault serves TLS on 8210 with no plain-HTTP listener, and no longer claims root or a shared root token', () => {
    const header = read('deploy/compose/production.env')
      .split('\n')
      .filter((l) => l.startsWith('#'))
      .join('\n');
    expect(header).toMatch(/TLS on 8210/);
    expect(header).toMatch(/no plain-HTTP\s+listener/);
    expect(header).not.toMatch(/runs as root|shared\s+10-year root token|shared root token/);
  });
});

describe('Helm Vault address defaults (#819)', () => {
  const values = parse(read('deploy/helm/magnet/values.yaml')) as Values;
  const base = parse(read('deploy/helm/values.base.yaml')) as Values;

  it('secrets.vaultAddr defaults to the TLS listener in the chart values and the base values', () => {
    expect(values.secrets.vaultAddr).toBe(DEFAULT);
    expect(base.secrets.vaultAddr).toBe(DEFAULT);
  });

  it('every Vault client defaults VAULT_ADDR to the TLS listener in the generated values', () => {
    for (const s of SERVICES) {
      expect(values.services[s]?.env?.['VAULT_ADDR'], s).toBe(DEFAULT);
    }
  });

  it('no chart default, source or template names plain-HTTP Vault or port 8200', () => {
    for (const rel of [
      'deploy/helm/magnet/values.yaml',
      'deploy/helm/values.base.yaml',
      'deploy/helm/magnet/templates/_helpers.tpl',
    ]) {
      expect(read(rel), rel).not.toMatch(/http:\/\/vault:8200|:8200\b/);
    }
    // deploy/services.yaml: the base (Helm) env of the three clients; Compose overrides are https too.
    expect(read('deploy/services.yaml')).not.toMatch(/http:\/\/vault:8200/);
  });

  it('the VAULT_ADDR substitution in _helpers.tpl matches the default it replaces', () => {
    expect(read('deploy/helm/magnet/templates/_helpers.tpl')).toContain(
      `(eq .key "VAULT_ADDR") (eq $v "${DEFAULT}")`,
    );
  });
});

const helmAvailable =
  spawnSync('helm', ['version', '--short'], { encoding: 'utf8' }).status === 0 &&
  existsSync(join(chart, 'charts'));
const helmRequired = process.env['CI'] === 'true';

describe.skipIf(!helmAvailable && !helmRequired)('Helm render of VAULT_ADDR (#819)', () => {
  it('renders secrets.vaultAddr into the three Vault clients and no 8200 by default', () => {
    if (helmRequired && !helmAvailable)
      throw new Error('helm and chart dependencies are required in CI');
    const base = ['template', 'magnet', chart, '-f', join(chart, 'ci/kind-values.yaml')];
    const out = spawnSync('helm', base, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).not.toMatch(/vault:8200/);
    const custom = spawnSync(
      'helm',
      [...base, '--set', 'secrets.vaultAddr=https://vault.example.com:8200'],
      {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      },
    );
    expect(custom.status, custom.stderr).toBe(0);
    expect(custom.stdout).toContain('value: "https://vault.example.com:8200"');
  });
});
