import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const read = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

type Env = Record<string, string>;
type ManifestService = { name: string; ports?: Record<string, number> };
type HelmService = { ports?: Record<string, number>; env?: Env };

const manifest = parse(read('../deploy/services.yaml')) as { services: ManifestService[] };
const compose = (
  parse(read('../deploy/compose/services.generated.yml')) as {
    services: Record<string, { environment?: Env }>;
  }
).services;
const helm = (
  parse(read('../deploy/helm/magnet/values.yaml')) as {
    services: Record<string, HelmService>;
  }
).services;

/** channel-gateway's internal mTLS listener port in the manifest (the source of both targets). */
function manifestInternalPort(): number | undefined {
  return manifest.services.find((s) => s.name === 'channel-gateway')?.ports?.internal;
}

/** Port of a URL, as a number. */
const portOf = (url: string | undefined): number => Number(new URL(url ?? '').port);

/** The scheme agent-registry's gRPC listener speaks: https only with its GRPC_TLS_* cert. */
const registryScheme = (env: Env | undefined): string =>
  env?.GRPC_TLS_CERT === undefined || env.GRPC_TLS_CERT === '' ? 'http:' : 'https:';

describe('agent-runtime channel delivery wiring in Compose', () => {
  const env = compose['agent-runtime']?.environment;

  it('points CHANNEL_GATEWAY_NOTIFY_URL at channel-gateway ports.internal', () => {
    const gatewayPort = compose['channel-gateway']?.environment?.INTERNAL_PORT;
    expect(gatewayPort ?? String(manifestInternalPort())).toBe(String(manifestInternalPort()));
    expect(portOf(env?.CHANNEL_GATEWAY_NOTIFY_URL)).toBe(manifestInternalPort());
  });

  it('uses the scheme agent-registry serves for REGISTRY_MTLS_URL', () => {
    const scheme = registryScheme(compose['agent-registry']?.environment);
    expect(new URL(env?.REGISTRY_MTLS_URL ?? '').protocol).toBe(scheme);
  });
});

describe('agent-runtime channel delivery wiring in Helm', () => {
  const env = helm['agent-runtime']?.env;

  it('points CHANNEL_GATEWAY_NOTIFY_URL at channel-gateway ports.internal and INTERNAL_PORT', () => {
    const gateway = helm['channel-gateway'];
    expect(portOf(env?.CHANNEL_GATEWAY_NOTIFY_URL)).toBe(gateway?.ports?.internal);
    expect(String(portOf(env?.CHANNEL_GATEWAY_NOTIFY_URL))).toBe(gateway?.env?.INTERNAL_PORT);
  });

  it('uses the scheme agent-registry serves for REGISTRY_MTLS_URL', () => {
    const scheme = registryScheme(helm['agent-registry']?.env);
    expect(new URL(env?.REGISTRY_MTLS_URL ?? '').protocol).toBe(scheme);
  });
});
