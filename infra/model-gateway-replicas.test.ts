import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

const read = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

const SINGLE_REPLICA = 1;
const FILES = [
  { path: '../deploy/helm/magnet/values.yaml', kind: 'helm' },
  { path: '../deploy/helm/magnet/values-saas.yaml', kind: 'helm' },
  { path: '../deploy/helm/magnet/values-selfhost.yaml', kind: 'helm' },
  { path: '../deploy/compose/services.generated.yml', kind: 'compose' },
] as const;

type Kind = (typeof FILES)[number]['kind'];

interface Parsed {
  services?: Record<string, { replicas?: number; deploy?: { replicas?: number } }>;
}

/** Replicas model-gateway is configured with in one file; an unset value is a single replica. */
function modelGatewayReplicas(text: string, kind: Kind): number {
  const svc = (parse(text) as Parsed | null)?.services?.['model-gateway'];
  const configured = kind === 'helm' ? svc?.replicas : svc?.deploy?.replicas;
  return configured ?? SINGLE_REPLICA;
}

const failureMessage = (path: string, replicas: number): string =>
  `model-gateway is configured with ${replicas} replicas in ${path}. Its credential cache is per ` +
  'process, so a second replica could keep using a deleted or replaced model-provider key for up ' +
  'to five minutes. Add cross-replica cache invalidation before scaling it past one replica.';

describe('model-gateway runs a single replica', () => {
  for (const { path, kind } of FILES) {
    it(`${path} configures at most one replica`, () => {
      const replicas = modelGatewayReplicas(read(path), kind);
      expect(replicas, failureMessage(path, replicas)).toBeLessThanOrEqual(SINGLE_REPLICA);
    });
  }

  it('reads the replica count from Helm values and from Compose deploy.replicas', () => {
    const two = 2;
    expect(
      modelGatewayReplicas(`services:\n  model-gateway:\n    replicas: ${two}\n`, 'helm'),
    ).toBe(two);
    expect(
      modelGatewayReplicas(
        `services:\n  model-gateway:\n    deploy:\n      replicas: ${two}\n`,
        'compose',
      ),
    ).toBe(two);
    expect(modelGatewayReplicas('services:\n  model-gateway:\n    env: {}\n', 'helm')).toBe(
      SINGLE_REPLICA,
    );
    expect(modelGatewayReplicas('services:\n  platform-api:\n    replicas: 2\n', 'helm')).toBe(
      SINGLE_REPLICA,
    );
  });

  it('fails with the reason when a file configures two replicas', () => {
    const replicas = modelGatewayReplicas('services:\n  model-gateway:\n    replicas: 2\n', 'helm');
    expect(replicas).toBeGreaterThan(SINGLE_REPLICA);
    expect(failureMessage('values-saas.yaml', replicas)).toMatch(
      /per process.*five minutes.*invalidation/,
    );
  });
});
