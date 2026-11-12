import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const chart = fileURLToPath(new URL('../deploy/helm/magnet', import.meta.url));

type HelmValues = { services?: Record<string, { env?: Record<string, string> }> };

/** policy-guard's env block in one values file. */
function guardEnv(rel: string): Record<string, string> {
  const values = parse(readFileSync(join(chart, rel), 'utf8')) as HelmValues;
  return values.services?.['policy-guard']?.env ?? {};
}

/** The gRPC peer settings policy-guard checks at startup (services/policy-guard/src/main.rs). */
const GRPC_PEERS = [
  'PRINCIPALS_URL',
  'TOOL_RISK_URL',
  'EXECUTOR_URL',
  'INTENT_JUDGE_URL',
  'USER_DIRECTORY_URL',
  'EGRESS_KEYS_URL',
  'COMPUTER_KEYS_URL',
];

describe('policy-guard production marking in Helm', () => {
  it('sets NODE_ENV=production in the saas and selfhost overlays', () => {
    for (const rel of ['values-saas.yaml', 'values-selfhost.yaml']) {
      expect(guardEnv(rel).NODE_ENV, rel).toBe('production');
    }
  });

  it('leaves NODE_ENV unset in values.yaml and the kind values', () => {
    for (const rel of ['values.yaml', 'ci/kind-values.yaml']) {
      expect(guardEnv(rel), rel).not.toHaveProperty('NODE_ENV');
    }
  });

  it('points no gRPC peer at a plaintext http:// URL in values.yaml', () => {
    const env = guardEnv('values.yaml');
    for (const key of GRPC_PEERS) {
      expect(env[key] ?? '', key).not.toMatch(/^http:\/\//);
    }
  });
});
