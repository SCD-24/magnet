import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

const read = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

interface ManifestService {
  name: string;
  ports: Record<string, number>;
  helmEnv?: Record<string, string>;
  compose?: { tls?: { prefix: string; mountPath: string } };
}
interface ComposeService {
  environment?: Record<string, unknown>;
  volumes?: string[];
}
type Generated = Record<string, ComposeService>;

const manifest = (parse(read('../deploy/services.yaml')) as { services: ManifestService[] })
  .services;
const generated = (
  parse(read('../deploy/compose/services.generated.yml')) as {
    services: Generated;
  }
).services;

/** The gRPC servers that serve mTLS only in Compose, as `host:port` from their manifest ports. */
const SERVERS = ['agent-registry', 'model-gateway', 'memory-engine', 'connector-runner'];
const manifestOf = (name: string): ManifestService => {
  const svc = manifest.find((s) => s.name === name);
  if (svc === undefined) throw new Error(`${name} missing from deploy/services.yaml`);
  return svc;
};
const targets = SERVERS.map((name) => `${name}:${manifestOf(name).ports.grpc}`);

/** The setting names of policy-guard's grpc_peers (services/policy-guard/src/main.rs). */
function guardPeerSettings(): string[] {
  const text = read('../services/policy-guard/src/main.rs');
  const start = text.indexOf('fn grpc_peers');
  const body = text.slice(start, text.indexOf('\n}', start));
  return [...body.matchAll(/\("([A-Z_]+)"/g)].map((m) => m[1] as string);
}

const envOf = (svc: ComposeService | undefined): Record<string, string> =>
  Object.fromEntries(Object.entries(svc?.environment ?? {}).map(([k, v]) => [k, String(v)]));

/** policy-guard peer settings that are not https:// in the generated env (unset counts too). */
function guardPlaintextPeers(services: Generated, settings: string[]): string[] {
  const env = envOf(services['policy-guard']);
  return settings.filter((key) => !(env[key] ?? '').startsWith('https://'));
}

/** `service.KEY` of every env value that names one of `peers` without an https:// scheme. */
function plaintextPeerValues(services: Generated, peers: string[]): string[] {
  return Object.entries(services).flatMap(([name, svc]) =>
    Object.entries(envOf(svc))
      .filter(([, value]) => peers.some((peer) => value.includes(peer)))
      .filter(([, value]) => !value.startsWith('https://'))
      .map(([key]) => `${name}.${key}`),
  );
}

describe('Compose gRPC peers of the mTLS-only servers', () => {
  const settings = guardPeerSettings();

  it('reads all seven policy-guard peer settings from grpc_peers', () => {
    expect(settings).toEqual([
      'PRINCIPALS_URL',
      'TOOL_RISK_URL',
      'EXECUTOR_URL',
      'INTENT_JUDGE_URL',
      'USER_DIRECTORY_URL',
      'EGRESS_KEYS_URL',
      'COMPUTER_KEYS_URL',
    ]);
  });

  it('sets every policy-guard gRPC peer to https:// (no grpc_peer_plaintext warning)', () => {
    expect(guardPlaintextPeers(generated, settings)).toEqual([]);
  });

  it('names agent-registry, model-gateway, memory-engine and connector-runner only over https://', () => {
    expect(targets).toEqual([
      'agent-registry:4101',
      'model-gateway:4102',
      'memory-engine:4103',
      'connector-runner:4121',
    ]);
    expect(plaintextPeerValues(generated, targets)).toEqual([]);
  });

  it('serves each of the four over mTLS with the helmEnv TLS paths and a TLS mount', () => {
    for (const name of SERVERS) {
      const svc = manifestOf(name);
      const env = envOf(generated[name]);
      for (const key of ['GRPC_TLS_CERT', 'GRPC_TLS_KEY', 'GRPC_TLS_CA']) {
        expect(env[key], `${name}.${key}`).toBe(svc.helmEnv?.[key] ?? `${key} not in helmEnv`);
      }
      const mountPath = svc.compose?.tls?.mountPath;
      expect(svc.compose?.tls?.prefix, name).toBe('GRPC');
      expect(
        generated[name]?.volumes?.some((v) => v.endsWith(`/${name}:${mountPath}:ro`)),
        name,
      ).toBe(true);
    }
  });

  it('flags a policy-guard peer put back to http:// (counterexample on an in-memory copy)', () => {
    for (const key of [
      'USER_DIRECTORY_URL',
      'PRINCIPALS_URL',
      'EXECUTOR_URL',
      'INTENT_JUDGE_URL',
    ]) {
      const copy = structuredClone(generated);
      const env = copy['policy-guard']?.environment as Record<string, string>;
      env[key] = env[key]?.replace(/^https:/, 'http:') ?? '';
      expect(env[key], key).toMatch(/^http:\/\//);
      expect(guardPlaintextPeers(copy, settings), key).toEqual([key]);
      expect(plaintextPeerValues(copy, targets), key).toEqual([`policy-guard.${key}`]);
    }
  });
});
