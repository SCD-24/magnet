/* eslint-disable max-lines -- generator rendering tests live beside the generated-compose tests */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import {
  loadServices,
  optionalCaFileErrors,
  renderCompose,
  renderHelm,
  validateSchema,
  // @ts-expect-error TS7016: the generator is an untyped .mjs script
} from '../scripts/gen-deploy.mjs';

const read = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

const composeText = read('../docker-compose.yml');
const generatedText = read('../deploy/compose/services.generated.yml');
const envText = read('../.env.example');

interface Service {
  image?: string;
  build?: { context: string; args?: Record<string, string> };
  environment?: Record<string, unknown> | string[];
  volumes?: string[];
  command?: string[];
  depends_on?: Record<string, { condition: string }>;
  healthcheck?: { test?: string[] };
  restart?: string;
}
const services = (parse(composeText) as { services: Record<string, Service> }).services;
const generated = (parse(generatedText) as { services: Record<string, Service> }).services;
const allServices: Record<string, Service> = { ...services, ...generated };

const envLines = (): string[] =>
  envText.split('\n').filter((l) => l.trim() !== '' && !l.trim().startsWith('#'));

const envEntries = (svc: Service): [string, string][] => {
  const env = svc.environment;
  if (!env) return [];
  if (Array.isArray(env)) {
    return env.map((e) => {
      const i = e.indexOf('=');
      return i < 0 ? [e, ''] : [e.slice(0, i), e.slice(i + 1)];
    });
  }
  return Object.entries(env).map(([k, v]) => [k, String(v)]);
};
const helmEnv = (name: string): Record<string, string> =>
  (loadServices() as { name: string; helmEnv?: Record<string, string> }[]).find(
    (s) => s.name === name,
  )?.helmEnv ?? {};

describe('docker-compose.yml', () => {
  it('defines the required services', () => {
    const required = [
      'postgres',
      'temporal',
      'keycloak',
      'vault',
      'minio',
      'spire-server',
      'spire-agent',
    ];
    for (const name of required) expect(Object.keys(services)).toContain(name);
  });

  it('includes the generated services; only opt-in ones sit behind the apps profile', () => {
    expect(composeText).toContain('deploy/compose/services.generated.yml');
    const optIn = ['channel-gateway'];
    const defaults = [
      'migrate',
      'agent-registry',
      'platform-api',
      'event-ingestion',
      'model-gateway',
      'memory-engine',
      'tool-mcp-registry',
      'agent-runtime',
      'agent-worker',
      'task-scheduler',
      'web-app',
      'policy-guard',
      'tls-init',
      // Web search is on by default (#351): connector-runner runs web_search through egress-proxy.
      'connector-runner',
      'egress-proxy',
      // Real Firecracker VMs by default (VM_DRIVER=fake in .env without KVM).
      'computer-runtime',
      // Brokers stored OAuth credentials; mTLS gRPC with Vault-backed storage.
      'oauth-broker',
    ];
    for (const name of defaults) {
      expect(generated, name).toHaveProperty(name);
      expect((generated[name] as { profiles?: string[] }).profiles, name).toBeUndefined();
    }
    for (const name of optIn) {
      expect((generated[name] as { profiles?: string[] }).profiles, name).toEqual(['apps']);
    }
  });

  it('keeps temporal-ui out of the default stack, behind its own profile (#1017)', () => {
    const ui = services['temporal-ui'] as Service & { profiles?: string[]; ports?: string[] };
    expect(ui.profiles).toEqual(['temporal-ui']);
    // Still published on the bind address, so the bind-guard check applies when it is started.
    expect(ui.ports).toEqual(['${MAGNET_BIND_ADDR:-127.0.0.1}:8233:8080']);
    expect(ui.depends_on?.['bind-guard']).toEqual({ condition: 'service_completed_successfully' });
    // Nothing may wait for it, or the default stack would not start without it.
    for (const [name, svc] of Object.entries(allServices)) {
      expect(Object.keys(svc.depends_on ?? {}), name).not.toContain('temporal-ui');
    }
    expect(composeText).toContain('docker compose --profile temporal-ui up -d');
  });

  it('wires agent-runtime to policy-guard over mTLS, with the dev TLS material generated first (#309)', () => {
    const env = Object.fromEntries(envEntries(generated['agent-runtime'] as Service));
    expect(env.GUARD_URL).toBe('https://policy-guard:4201');
    for (const key of ['RUNTIME_TLS_CERT', 'RUNTIME_TLS_KEY', 'RUNTIME_TLS_CA']) {
      expect(env[key], key).toMatch(/^\/var\/run\/magnet\/tls\//);
    }
    // tool-mcp-registry is in the default stack (own DB role, #335), so the tool catalogue is on.
    expect(env.TOOL_REGISTRY_URL).toBe('https://tool-mcp-registry:4111');
    const runtime = generated['agent-runtime'] as Service & {
      depends_on?: Record<string, { condition: string }>;
    };
    expect(
      runtime.volumes?.some((v) => /\/agent-runtime:\/var\/run\/magnet\/tls:ro$/.test(v)),
    ).toBe(true);
    expect(runtime.depends_on?.['policy-guard']).toBeDefined();
    // Chat must start while the registry is down, so agent-runtime does not wait for it.
    expect(runtime.depends_on).not.toHaveProperty('tool-mcp-registry');
    expect(runtime.depends_on?.['tls-init']?.condition).toBe('service_completed_successfully');
    const guard = generated['policy-guard'] as Service & {
      depends_on?: Record<string, { condition: string }>;
    };
    expect(guard.depends_on?.['tls-init']?.condition).toBe('service_completed_successfully');
  });

  it('plumbs optional MAGNET_ADMIN_EMAILS to platform-api and agent-registry only', () => {
    const helm = parse(read('../deploy/helm/magnet/values.yaml')) as {
      services: Record<string, { env: Record<string, string> }>;
    };
    for (const name of ['platform-api', 'agent-registry']) {
      const env = Object.fromEntries(envEntries(generated[name] as Service));
      expect(env.MAGNET_ADMIN_EMAILS, name).toBe('${MAGNET_ADMIN_EMAILS:-}');
      expect(helm.services[name]?.env.MAGNET_ADMIN_EMAILS, name).toBe('');
    }
    expect(generatedText.match(/^\s+MAGNET_ADMIN_EMAILS:/gm)).toHaveLength(2);
    expect(read('../.env.example')).toMatch(/^MAGNET_ADMIN_EMAILS=$/m);
  });

  it('gives every web search service the same provider, defaulting to brave (#351)', () => {
    for (const name of ['platform-api', 'agent-runtime', 'connector-runner']) {
      const env = Object.fromEntries(envEntries(generated[name] as Service));
      expect(env.WEB_SEARCH_PROVIDER, name).toBe('${WEB_SEARCH_PROVIDER:-brave}');
    }
    // platform-api reports web search available only with its model-gateway client; agent-runtime
    // needs the same gateway for the key check, else it drops web_search.
    const api = Object.fromEntries(envEntries(generated['platform-api'] as Service));
    const runtime = Object.fromEntries(envEntries(generated['agent-runtime'] as Service));
    expect(runtime.MODEL_GATEWAY_URL).toBe(helmEnv('agent-runtime').MODEL_GATEWAY_URL);
    expect(api.MODEL_GATEWAY_URL).toBe(runtime.MODEL_GATEWAY_URL);
    const runner = generated['connector-runner'] as Service & {
      depends_on?: Record<string, { condition: string }>;
    };
    expect(runner.depends_on).toHaveProperty('egress-proxy');

    const helm = parse(read('../deploy/helm/magnet/values.yaml')) as {
      services: Record<string, { env: Record<string, string> }>;
    };
    for (const name of ['platform-api', 'agent-runtime', 'connector-runner']) {
      expect(helm.services[name]?.env.WEB_SEARCH_PROVIDER, name).toBe('brave');
    }
    // Helm agent-runtime reaches the same model-gateway as agent-worker for the key check.
    expect(helm.services['agent-runtime']?.env.MODEL_GATEWAY_URL).toBe(
      helm.services['agent-worker']?.env.MODEL_GATEWAY_URL,
    );
    expect(helm.services['agent-runtime']?.env.MODEL_GATEWAY_URL).toBeTruthy();
  });

  it('points policy-guard at computer-runtime in Helm and Compose, without waiting for it', () => {
    const helm = parse(read('../deploy/helm/magnet/values.yaml')) as {
      services: Record<string, { enabled: boolean; env: Record<string, string> }>;
    };
    expect(helm.services['computer-runtime']?.enabled).toBe(true);
    expect(helm.services['policy-guard']?.env.COMPUTER_KEYS_URL).toBe(
      'https://computer-runtime:4241',
    );
    const guard = generated['policy-guard'] as Service & { depends_on?: Record<string, unknown> };
    const env = Object.fromEntries(envEntries(guard));
    expect(env.COMPUTER_KEYS_URL).toBe('https://computer-runtime:4241');
    // The key push retries; the guard must start while KVM or the VM image is missing.
    expect(guard.depends_on).not.toHaveProperty('computer-runtime');
  });

  it('keeps the egress-proxy VM listener (4213) off the host and points computer-runtime at it', () => {
    const egress = generated['egress-proxy'] as Service & { ports?: string[] };
    // 4211 (gRPC) and 4212 (HTTP proxy) are unpublished (compose.unpublish); in-network clients reach them.
    expect(egress.ports).toEqual(['${MAGNET_BIND_ADDR:-127.0.0.1}:4210:4210']);
    expect(Object.fromEntries(envEntries(egress)).EGRESS_VM_PROXY_PORT).toBe('4213');
    const runtime = Object.fromEntries(envEntries(generated['computer-runtime'] as Service));
    expect(runtime.FIRECRACKER_EGRESS_PROXY_ADDR).toBe('egress-proxy:4213');
    // Compose only: the Helm egress-proxy env must not carry the VM listener port.
    const helm = parse(read('../deploy/helm/magnet/values.yaml')) as {
      services: Record<string, { env: Record<string, string> }>;
    };
    expect(helm.services['egress-proxy']?.env).not.toHaveProperty('EGRESS_VM_PROXY_PORT');
  });

  it('publishes no connector-runner gRPC port and only manifest ports that compose.unpublish does not name', () => {
    const manifest = loadServices() as {
      name: string;
      ports: Record<string, number>;
      compose?: { unpublish?: string[] };
    }[];
    const runner = generated['connector-runner'] as Service & { ports?: string[] };
    const grpc = manifest.find((s) => s.name === 'connector-runner')?.ports.grpc;
    expect(grpc).toBeDefined();
    expect(JSON.stringify(runner.ports ?? [])).not.toContain(`${grpc}:`);
    for (const svc of manifest) {
      for (const kind of svc.compose?.unpublish ?? []) {
        expect(svc.ports, `${svc.name}.${kind}`).toHaveProperty(kind);
      }
    }
  });

  it('binds every published port to MAGNET_BIND_ADDR (loopback by default)', () => {
    const prefix = '${MAGNET_BIND_ADDR:-127.0.0.1}:';
    let count = 0;
    for (const [file, svcs] of [
      ['docker-compose.yml', services],
      ['services.generated.yml', generated],
    ] as const) {
      for (const [name, svc] of Object.entries(svcs)) {
        for (const port of (svc as Service & { ports?: string[] }).ports ?? []) {
          expect(String(port).startsWith(prefix), `${file} ${name}: ${String(port)}`).toBe(true);
          count += 1;
        }
      }
    }
    expect(count).toBeGreaterThan(0);
  });

  it('keeps the dev:all gRPC ports 4101-4103 published, loopback-bound', () => {
    const bound = (name: string, port: number): string[] =>
      ((generated[name] as Service & { ports?: string[] }).ports ?? []).filter((p) =>
        p.endsWith(`:${port}:${port}`),
      );
    const prefix = '${MAGNET_BIND_ADDR:-127.0.0.1}:';
    expect(bound('agent-registry', 4101)).toEqual([`${prefix}4101:4101`]);
    expect(bound('model-gateway', 4102)).toEqual([`${prefix}4102:4102`]);
    expect(bound('memory-engine', 4103)).toEqual([`${prefix}4103:4103`]);
  });

  it('runs computer-runtime privileged with the Firecracker driver by default', () => {
    const runtime = generated['computer-runtime'] as Service & {
      build: { target?: string };
      privileged?: boolean;
      depends_on?: Record<string, { condition: string }>;
    };
    const env = Object.fromEntries(envEntries(runtime));
    expect(runtime.build.target).toBe('computer-runtime-firecracker');
    expect(runtime.privileged).toBe(true);
    expect(env.VM_DRIVER).toBe('${VM_DRIVER:-firecracker}');
    expect(env.VM_IMAGE_VERSION).toBe('${VM_IMAGE_VERSION:-dev}');
    expect(env.FIRECRACKER_BIN).toBe(`${env.FIRECRACKER_IMAGE_DIR}/bin/firecracker`);
    expect(env.FIRECRACKER_JAILER_BIN).toBe(`${env.FIRECRACKER_IMAGE_DIR}/bin/jailer`);
    expect(Number(env.FIRECRACKER_JAILER_UID)).toBeGreaterThan(0);
    expect(Number(env.FIRECRACKER_JAILER_GID)).toBeGreaterThan(0);
    const mounts = runtime.volumes ?? [];
    // The source may hold `${VAR:-default}`, so split at the container path, not the first `:`.
    const mountOf = (dir: string) => {
      const mount = mounts.find((v) => v.endsWith(`:${dir}`) || v.endsWith(`:${dir}:ro`));
      return mount?.slice(0, mount.lastIndexOf(`:${dir}`));
    };
    expect(mountOf(env.FIRECRACKER_IMAGE_DIR as string)).toBe(
      '${AGENT_VM_IMAGE_DIR:-../../.agent-vm-image}',
    );
    const state = mountOf(env.FIRECRACKER_STATE_DIR as string);
    const archive = mountOf(env.FIRECRACKER_ARCHIVE_DIR as string);
    expect(state).toBeTruthy();
    expect(archive).toBeTruthy();
    expect(archive).not.toBe(state);
    // The runtime never creates the cold-tier marker: a one-shot does, before it starts.
    expect(runtime.depends_on?.['computer-cold-tier-init']).toEqual({
      condition: 'service_completed_successfully',
    });
    const init = services['computer-cold-tier-init'] as Service & { entrypoint?: string[] };
    expect(init?.volumes).toContain(`${archive}:/cold-tier`);
    expect(init?.entrypoint?.join(' ')).toContain('touch /cold-tier/.magnet-cold-tier');
    for (const key of ['VM_ISSUER_CA_CERT', 'VM_ISSUER_CA_KEY']) {
      expect(env[key], key).toMatch(/^\/var\/run\/magnet\/vm-issuer\//);
    }
    expect(
      mounts.some((v) => /\/computer-runtime\/vm-issuer:\/var\/run\/magnet\/vm-issuer:ro$/.test(v)),
    ).toBe(true);
  });

  it('points agent-worker at memory-engine and model-gateway over mTLS, as its helmEnv does', () => {
    const worker = Object.fromEntries(envEntries(generated['agent-worker'] as Service));
    const helm = helmEnv('agent-worker');
    for (const key of ['URL', 'TLS_CERT', 'TLS_KEY', 'TLS_CA'].flatMap((k) => [
      `MEMORY_ENGINE_${k}`,
      `MODEL_GATEWAY_${k}`,
    ])) {
      expect(worker[key], key).toBe(helm[key] ?? `${key} missing from helmEnv`);
    }
  });

  it('points every computer-runtime consumer at it over mTLS', () => {
    const url = 'https://computer-runtime:4241';
    const worker = Object.fromEntries(envEntries(generated['agent-worker'] as Service));
    expect(worker.COMPUTER_URL).toBe(url);
    for (const key of ['COMPUTER_TLS_CERT', 'COMPUTER_TLS_KEY', 'COMPUTER_TLS_CA']) {
      expect(worker[key], key).toMatch(/^\/var\/run\/magnet\/tls\//);
    }
    expect(
      generated['agent-worker']?.volumes?.some((v) =>
        v.endsWith('/agent-worker:/var/run/magnet/tls:ro'),
      ),
    ).toBe(true);
    const runtime = Object.fromEntries(envEntries(generated['agent-runtime'] as Service));
    expect(runtime.COMPUTER_URL).toBe(url);
    expect(runtime.COMPUTER_VMS_AVAILABLE).toBe('${COMPUTER_VMS_AVAILABLE:-true}');
    const api = Object.fromEntries(envEntries(generated['platform-api'] as Service));
    expect(api.COMPUTER_URL).toBe(url);
    expect(api.COMPUTER_VMS_AVAILABLE).toBe('${COMPUTER_VMS_AVAILABLE:-true}');
    expect(api.COMPUTER_TICKET_SECRET).toBe('${COMPUTER_TICKET_SECRET:?set in .env}');
    for (const name of ['agent-worker', 'agent-runtime', 'platform-api']) {
      const deps = (generated[name] as { depends_on?: Record<string, unknown> }).depends_on;
      expect(deps, name).not.toHaveProperty('computer-runtime');
    }
  });

  it('leaves the Helm computer-runtime free of Compose-only settings', () => {
    const helm = parse(read('../deploy/helm/magnet/values.yaml')) as {
      services: Record<string, Record<string, unknown> & { env: Record<string, string> }>;
    };
    const k8s = helm.services['computer-runtime'];
    for (const key of ['privileged', 'volumes', 'target']) {
      expect(k8s, key).not.toHaveProperty(key);
    }
    // The only Helm secret file is the VM CA certificate guests are to trust (no key).
    expect(k8s).toHaveProperty('secretFiles', [
      {
        mountPath: '/var/run/magnet/vm-ca',
        path: 'magnet/computer-runtime/vm-ca',
        keys: ['ca.crt'],
      },
    ]);
    expect(Object.keys(k8s?.env ?? {}).sort()).toEqual([
      'COMPUTER_TLS_BUNDLE',
      'COMPUTER_TLS_CERT',
      'COMPUTER_TLS_KEY',
      'COMPUTER_VM_CA_CERT',
      'LOG_LEVEL',
      'MAGNET_TLS_KX',
      'SHARED_FILES_S3_BUCKET',
      'SHARED_RELEASE_SWEEP',
      'SHARED_SYNC_WRITE_SCOPE',
      'WAKE_MAX_PENDING_PER_AGENT',
      'WAKE_MAX_PENDING_PER_USER',
      'WAKE_MAX_PER_AGENT_PER_DAY',
    ]);
  });

  it('runs tool-mcp-registry in the default stack with its own DB role and mTLS server (#335)', () => {
    const registry = generated['tool-mcp-registry'] as Service & {
      depends_on?: Record<string, { condition: string }>;
    };
    const env = Object.fromEntries(envEntries(registry));
    expect(env.DATABASE_URL).toMatch(
      /^postgres:\/\/magnet_tool_registry:.+@postgres:5432\/magnet\?sslmode=\$\{MAGNET_DB_SSLMODE:-verify-full\}&sslrootcert=\/var\/run\/magnet\/tls\/bundle\.pem$/,
    );
    for (const key of ['GRPC_TLS_CERT', 'GRPC_TLS_KEY', 'GRPC_TLS_CA']) {
      expect(env[key], key).toMatch(/^\/var\/run\/magnet\/tls\//);
    }
    expect(registry.depends_on?.migrate?.condition).toBe('service_completed_successfully');
    expect(registry.depends_on?.['tls-init']?.condition).toBe('service_completed_successfully');
    // policy-guard reaches ToolRisk over mTLS now that the server requires it.
    const guard = Object.fromEntries(envEntries(generated['policy-guard'] as Service));
    expect(guard.TOOL_RISK_URL).toBe('https://tool-mcp-registry:4111');
  });

  it('sets TOOL_REGISTRY_URL for every service that reads it, with client mTLS material (#335)', () => {
    const readers = ['platform-api', 'agent-runtime'];
    for (const name of readers) {
      const svc = generated[name] as Service & {
        depends_on?: Record<string, { condition: string }>;
      };
      const env = Object.fromEntries(envEntries(svc));
      expect(env.TOOL_REGISTRY_URL, name).toBe('https://tool-mcp-registry:4111');
      // Both must start while the registry is down or unhealthy, so neither waits for it.
      expect(svc.depends_on, name).not.toHaveProperty('tool-mcp-registry');
      expect(svc.depends_on?.['tls-init']?.condition, name).toBe('service_completed_successfully');
      expect(
        svc.volumes?.some((v) => new RegExp(`/${name}:/var/run/magnet/tls:ro$`).test(v)),
        name,
      ).toBe(true);
    }
    // platform-api presents its GUARD_TLS_* client certificate (SPIFFE id platform-api, the
    // caller Policy Guard's approval and policy-rule RPCs and tool-mcp-registry's ToolAdmin allow).
    const apiSvc = generated['platform-api'] as Service & {
      depends_on?: Record<string, unknown>;
    };
    const api = Object.fromEntries(envEntries(apiSvc));
    for (const key of ['GUARD_TLS_CERT', 'GUARD_TLS_KEY', 'GUARD_TLS_CA']) {
      expect(api[key], key).toMatch(/^\/var\/run\/magnet\/tls\//);
    }
    // GUARD_URL builds the Policy Guard client; it connects lazily, so no dependsOn.
    expect(api.GUARD_URL).toBe('https://policy-guard:4201');
    expect(apiSvc.depends_on ?? {}).not.toHaveProperty('policy-guard');
  });

  it('wires channel-gateway to policy-guard and event-ingestion over mTLS', () => {
    const gateway = generated['channel-gateway'] as Service;
    const ingestion = generated['event-ingestion'] as Service & { ports?: string[] };
    const gw = Object.fromEntries(envEntries(gateway));
    const ing = Object.fromEntries(envEntries(ingestion));
    expect(gw.GUARD_URL).toBe('https://policy-guard:4201');
    expect(gw.INGESTION_URL).toMatch(/^https:\/\/event-ingestion:4011$/);
    for (const key of ['GATEWAY_TLS_CERT', 'GATEWAY_TLS_KEY', 'GATEWAY_TLS_CA']) {
      expect(gw[key], key).toMatch(/^\/var\/run\/magnet\/tls\//);
    }
    expect(ing.CHANNEL_PORT).toBe('4011');
    for (const key of ['CHANNEL_TLS_CERT', 'CHANNEL_TLS_KEY', 'CHANNEL_TLS_CA']) {
      expect(ing[key], key).toMatch(/^\/var\/run\/magnet\/tls\//);
    }
    for (const [name, svc] of [
      ['channel-gateway', gateway],
      ['event-ingestion', ingestion],
    ] as const) {
      expect(svc.depends_on?.['tls-init']?.condition, name).toBe('service_completed_successfully');
      expect(
        svc.volumes?.some((v) => new RegExp(`/${name}:/var/run/magnet/tls:ro$`).test(v)),
        name,
      ).toBe(true);
    }
    // The channel listener is internal to the compose network.
    expect(JSON.stringify(ingestion.ports ?? [])).not.toContain('4011');
  });

  it('wires agent-worker to platform-api internal routine-actions listener over mTLS', () => {
    const apiSvc = generated['platform-api'] as Service & { ports?: string[] };
    const api = Object.fromEntries(envEntries(apiSvc));
    const worker = Object.fromEntries(envEntries(generated['agent-worker'] as Service));
    expect(api.INTERNAL_PORT).toBe('4001');
    expect(worker.ROUTINES_API_URL).toBe('https://platform-api:4001');
    for (const key of ['ROUTINES_API_TLS_CERT', 'ROUTINES_API_TLS_KEY', 'ROUTINES_API_TLS_CA']) {
      expect(worker[key], key).toMatch(/^\/var\/run\/magnet\/tls\//);
    }
    expect(
      generated['agent-worker']?.volumes?.some((v) =>
        v.endsWith('/agent-worker:/var/run/magnet/tls:ro'),
      ),
    ).toBe(true);
    // The internal listener is reachable on the compose network only, never published.
    expect(JSON.stringify(apiSvc.ports ?? [])).toContain('4000');
    expect(JSON.stringify(apiSvc.ports ?? [])).not.toContain('4001');
  });

  it('requires the tool-mcp-registry DB password with no default', () => {
    const registry = generated['tool-mcp-registry'] as Service;
    const env = Object.fromEntries(envEntries(registry));
    expect(env.DATABASE_URL).toContain('${TOOL_REGISTRY_DB_PASSWORD:?set in .env}');
    expect(env.DATABASE_URL).not.toContain('TOOL_REGISTRY_DB_PASSWORD:-');
  });

  it('gives every long-running service MAGNET_RESTART_POLICY; one-shots keep their fixed policy', () => {
    // Restarting a one-shot would re-run its job, so these never follow the variable.
    const fixed: Record<string, string> = {
      migrate: 'no',
      'tls-init': 'no',
      'bind-guard': 'no',
      'db-bootstrap': 'no',
      'keycloak-realm-security': 'no',
      'vault-init': 'no',
      'vault-volume-init': 'no',
      'seed-agent': 'no',
      'minio-init': 'no',
      'computer-cold-tier-init': 'no',
      'spire-socket-init': 'no',
      'spire-agent-preflight': 'no',
      'spire-bootstrap': 'no',
      'temporal-schema': 'no',
      'temporal-init': 'no',
    };
    // Long-running services that follow the variable with their own default.
    const ownDefault: Record<string, string> = {
      // Bounded while the variable is unset: a persistent failure stops after 5 retries.
      'spire-agent': '${MAGNET_RESTART_POLICY:-on-failure:5}',
    };
    for (const [name, svc] of Object.entries(allServices)) {
      const expected = fixed[name] ?? ownDefault[name] ?? '${MAGNET_RESTART_POLICY:-no}';
      expect(svc.restart, name).toBe(expected);
    }
  });

  it('pins every image to a non-latest tag', () => {
    for (const [name, svc] of Object.entries(allServices)) {
      const image = svc.image ?? '';
      const tag = image.slice(image.lastIndexOf('/') + 1).split(':')[1];
      expect(tag, name).toBeTruthy();
      expect(tag, name).not.toBe('latest');
    }
  });

  it('runs Postgres 18 on its own volume at the PG18 data layout', () => {
    const image = services['postgres']?.image ?? '';
    expect(image).toMatch(/^pgvector\/pgvector:[\w.-]+-pg18-[\w.-]+@sha256:[a-f0-9]{64}$/);
    for (const name of ['db-bootstrap', 'computer-cold-tier-init']) {
      expect(services[name]?.image, name).toBe(image);
    }
    // PGDATA is /var/lib/postgresql/18/docker; a mount at the old .../data path would not hold it.
    expect(services['postgres']?.volumes).toContain('postgres18-data:/var/lib/postgresql');
    const declared = Object.keys((parse(composeText) as { volumes: object }).volumes);
    expect(declared).toContain('postgres18-data');
    // The stack no longer uses the PG16 volume. Undeclared does not keep `down -v` from deleting it.
    expect(declared).not.toContain('postgres-data');
    // The first-time init server listens on the Unix socket only; a socket probe reads it as healthy.
    expect(services['postgres']?.healthcheck?.test?.join(' ')).toMatch(
      /pg_isready -h 127\.0\.0\.1 -p 5432 /,
    );
  });

  it('runs the pinned PGSTY Silo image (tag and digest) for minio and minio-init, not a build', () => {
    const minio = services.minio as Service & { ports?: string[] };
    const init = services['minio-init'];
    expect(minio?.build).toBeUndefined();
    expect(init?.build).toBeUndefined();
    expect(minio?.image).toMatch(
      /^docker\.io\/pgsty\/silo:RELEASE\.\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z@sha256:[0-9a-f]{64}$/,
    );
    expect(init?.image).toBe(minio?.image);
    // CI runs the same image for its scoped-user and bootstrap steps.
    expect(read('../.github/workflows/ci.yml')).toContain(`MINIO_MC_IMAGE: ${minio?.image}`);
    expect(minio?.healthcheck?.test).toEqual(['CMD', 'silo', 'healthcheck', 'ready']);
    expect(minio?.ports).toEqual([
      '${MAGNET_BIND_ADDR:-127.0.0.1}:9000:9000',
      '${MAGNET_BIND_ADDR:-127.0.0.1}:9001:9001',
    ]);
  });

  it('bootstraps the private magnet-shared bucket with a one-shot minio-init service', () => {
    const init = services['minio-init'] as
      (Service & { command?: string[]; entrypoint?: string[]; depends_on?: string[] }) | undefined;
    expect(init?.depends_on).toContain('minio');
    expect(init?.command).toEqual(['${SHARED_FILES_S3_BUCKET:-magnet-shared}']);
    const environment = (init as { environment?: Record<string, string> } | undefined)?.environment;
    expect(environment?.SHARED_FILES_S3_BUCKET).toBe('${SHARED_FILES_S3_BUCKET:-magnet-shared}');
    const helm = parse(read('../deploy/helm/magnet/values.yaml')) as {
      services: Record<string, { env: Record<string, string> }>;
    };
    for (const name of ['platform-api', 'agent-worker', 'computer-runtime']) {
      const env = Object.fromEntries(envEntries(generated[name] as Service));
      expect(env.SHARED_FILES_S3_BUCKET).toBe(environment?.SHARED_FILES_S3_BUCKET);
      expect(helm.services[name]?.env.SHARED_FILES_S3_BUCKET).toBe('magnet-shared');
    }
    expect(init?.entrypoint).toEqual(['/bin/sh', '/bootstrap-buckets.sh']);
    expect(init?.volumes).toContain('./infra/minio/bootstrap-buckets.sh:/bootstrap-buckets.sh:ro');
    const script = read('../infra/minio/bootstrap-buckets.sh');
    expect(script).toContain('mc mb --ignore-existing');
    expect(script).toContain('mc anonymous set none');
  });

  it('gives minio-init one required password per service and runs no service as MinIO root', () => {
    const init = services['minio-init'] as
      (Service & { environment?: Record<string, string> }) | undefined;
    for (const name of ['PLATFORM_API', 'AGENT_WORKER', 'COMPUTER_RUNTIME', 'MEMORY_ENGINE']) {
      expect(init?.environment?.[`MINIO_${name}_PASSWORD`]).toBe(
        '${' + `MINIO_${name}_PASSWORD:?set in .env}`,
      );
      expect(envText).toMatch(new RegExp(`^MINIO_${name}_PASSWORD=$`, 'm'));
    }
    const runtime = Object.fromEntries(envEntries(generated['computer-runtime'] as Service));
    expect(runtime.SHARED_FILES_S3_ACCESS_KEY).toBe('magnet-computer-runtime');
    expect(runtime.SHARED_FILES_S3_SECRET_KEY).toContain('${MINIO_COMPUTER_RUNTIME_PASSWORD:?');
    const memory = Object.fromEntries(envEntries(generated['memory-engine'] as Service));
    expect(memory.SHARED_FILES_S3_ACCESS_KEY).toBe('magnet-memory-engine');
    expect(memory.SHARED_FILES_S3_SECRET_KEY).toContain('${MINIO_MEMORY_ENGINE_PASSWORD:?');
    expect(generatedText).not.toMatch(/MINIO_ROOT_(USER|PASSWORD)/);
  });

  it('creates one scoped user and policy per service without echoing secrets or failing silently', () => {
    const script = read('../infra/minio/bootstrap-buckets.sh');
    for (const name of ['PLATFORM_API', 'AGENT_WORKER', 'COMPUTER_RUNTIME', 'MEMORY_ENGINE']) {
      expect(script).toContain(
        `: "\${MINIO_${name}_PASSWORD:?MINIO_${name}_PASSWORD is required}"`,
      );
    }
    expect(script).toContain('MIN_SECRET_LENGTH=8');
    expect(script).not.toMatch(/set -\w*x|echo .*PASSWORD/);
    expect(script).toContain('mc admin user add local "$user" "$password"');
    expect(script).toContain('mc admin policy create local "$user"');
    // attach is skipped only when the user already carries the policy; other failures stop the script
    expect(script).toContain('info="$(mc admin user info local "$user")"');
    expect(script).toContain('*"PolicyName: $user") return 0 ;;');
    expect(script).toContain('mc admin policy attach local "$user" --user "$user"');
    expect(script).not.toMatch(/attach[^\n]*\|\|/);
    expect(script).not.toMatch(/mc (rb|rm)\b/);
    // agent-worker: its checkpoint prefix only
    const worker = script.slice(
      script.indexOf('worker_policy()'),
      script.indexOf('platform_policy()'),
    );
    expect(worker).toContain('arn:aws:s3:::$SHARED_BUCKET/$CHECKPOINT_PREFIX/*');
    expect(worker).not.toContain('Deny');
    expect(worker.match(/"Resource"/g)).toHaveLength(2);
    // computer-runtime may read the bucket's versioning state (the sweep's R8 check, #1430); no
    // other service policy names the action
    const runtimePolicy = script.slice(
      script.indexOf('runtime_policy()'),
      script.indexOf('memory_policy()'),
    );
    expect(runtimePolicy).toContain('"s3:ListBucket","s3:GetBucketVersioning"');
    expect(script.match(/"s3:GetBucketVersioning"/g)).toHaveLength(1);
    expect(script).toContain('SHARED_BUCKET="${SHARED_FILES_S3_BUCKET:-magnet-shared}"');
    expect(script).toContain('CHECKPOINT_PREFIX=step-checkpoints');
    expect(script).toContain('RUNTIME_PREFIX=shared');
  });

  it('expires the worker checkpoints after 7 days with one prefixed rule and never touches the shared files (#1430 R7)', () => {
    const script = read('../infra/minio/bootstrap-buckets.sh');
    expect(script).toContain('CHECKPOINT_EXPIRE_DAYS=7');
    const adds = script.match(/^.*mc ilm rule add.*$/gm) ?? [];
    expect(adds).toHaveLength(1);
    const rule = script.slice(script.indexOf('mc ilm rule add'));
    // the rule is scoped to the checkpoint prefix, with the trailing slash, and expires only
    expect(rule).toContain('--prefix "$CHECKPOINT_PREFIX/"');
    expect(rule).toContain('--expire-days "$CHECKPOINT_EXPIRE_DAYS"');
    expect(rule).toContain('"local/$SHARED_BUCKET"');
    expect(rule).not.toMatch(/--prefix ""|--prefix "\/"/);
    // re-running adds no second rule: the add sits in the branch where the prefix is not listed
    expect(script).toContain('rules="$(mc ilm rule ls "local/$SHARED_BUCKET"');
    expect(script).toContain('*"$CHECKPOINT_PREFIX/"*) ;;');
    // no other lifecycle command: nothing removes or rewrites rules
    expect(script).not.toMatch(/mc ilm (rule (rm|remove|edit)|import|export)\b/);
    expect(script.match(/mc ilm /g)).toHaveLength(2);
  });

  it('wires SHARED_FILES_S3_* into agent-worker for Compose and Kubernetes (#295)', () => {
    const worker = generated['agent-worker'] as Service & {
      depends_on?: Record<string, { condition: string }>;
    };
    const env = Object.fromEntries(envEntries(worker));
    expect(env.SHARED_FILES_S3_ENDPOINT).toBe('http://minio:9000');
    expect(env.SHARED_FILES_S3_ACCESS_KEY).toBe('magnet-agent-worker');
    expect(env.SHARED_FILES_S3_SECRET_KEY).toContain('${MINIO_AGENT_WORKER_PASSWORD:?');
    expect(worker.depends_on?.['minio-init']).toEqual({
      condition: 'service_completed_successfully',
    });

    const helm = parse(read('../deploy/helm/magnet/values.yaml')) as {
      services: Record<
        string,
        { env: Record<string, string>; secretEnv: Record<string, { path: string; key: string }> }
      >;
    };
    const k8s = helm.services['agent-worker'];
    expect(k8s?.env.SHARED_FILES_S3_ENDPOINT).toBeTruthy();
    expect(k8s?.secretEnv.SHARED_FILES_S3_ACCESS_KEY).toEqual({
      path: 'magnet/agent-worker/s3',
      key: 'access_key',
    });
    expect(k8s?.secretEnv.SHARED_FILES_S3_SECRET_KEY).toEqual({
      path: 'magnet/agent-worker/s3',
      key: 'secret_key',
    });
  });

  it('wires SHARED_FILES_S3_* into platform-api for the shared folder, Compose and Kubernetes', () => {
    const api = generated['platform-api'] as Service & {
      depends_on?: Record<string, { condition: string }>;
    };
    const env = Object.fromEntries(envEntries(api));
    expect(env.SHARED_FILES_S3_ENDPOINT).toBe('http://minio:9000');
    expect(env.SHARED_FILES_S3_ACCESS_KEY).toBe('magnet-platform-api');
    expect(env.SHARED_FILES_S3_SECRET_KEY).toContain('${MINIO_PLATFORM_API_PASSWORD:?');
    expect(api.depends_on?.['minio-init']).toEqual({
      condition: 'service_completed_successfully',
    });

    const helm = parse(read('../deploy/helm/magnet/values.yaml')) as {
      services: Record<
        string,
        { env: Record<string, string>; secretEnv: Record<string, { path: string; key: string }> }
      >;
    };
    const k8s = helm.services['platform-api'];
    expect(k8s?.env.SHARED_FILES_S3_ENDPOINT).toBeTruthy();
    expect(k8s?.secretEnv.SHARED_FILES_S3_ACCESS_KEY).toEqual({
      path: 'magnet/platform-api/s3',
      key: 'access_key',
    });
    expect(k8s?.secretEnv.SHARED_FILES_S3_SECRET_KEY).toEqual({
      path: 'magnet/platform-api/s3',
      key: 'secret_key',
    });
  });

  it('runs a persistent file-storage Vault, not dev mode, with its data on a named volume', () => {
    const vault = services.vault as
      (Service & { command?: unknown; entrypoint?: string[] }) | undefined;
    expect(composeText).not.toMatch(/server -dev/);
    expect(JSON.stringify(vault?.environment)).not.toContain('VAULT_DEV_ROOT_TOKEN_ID');
    expect(vault?.entrypoint).toEqual(['/bin/sh', '/vault/entrypoint.sh']);
    expect(vault?.volumes).toContain('vault-data:/vault/file');
    expect(vault?.volumes).toContain('./infra/vault/config.hcl:/vault/config/config.hcl:ro');
    expect(vault?.volumes).toContain('./infra/vault/entrypoint.sh:/vault/entrypoint.sh:ro');
    expect(vault?.healthcheck?.test).toBeTruthy();
    const declared = (parse(composeText) as { volumes: Record<string, unknown> }).volumes;
    expect(Object.keys(declared)).toEqual(
      expect.arrayContaining(['vault-data', 'vault-init-data']),
    );
    // The storage path in the config is the mounted data volume.
    expect(read('../infra/vault/config.hcl')).toContain('path = "/vault/file"');
  });

  it('runs Vault as the non-root vault user after a one-shot root chown of its volume (#819)', () => {
    const vault = services.vault as Service & { user?: string };
    expect(vault.user).toBe('vault:vault');
    expect(vault.depends_on?.['vault-volume-init']).toEqual({
      condition: 'service_completed_successfully',
    });
    const migrate = services['vault-volume-init'] as Service & {
      user?: string;
      entrypoint?: string[];
    };
    expect(migrate.user).toBe('0:0');
    expect(migrate.image).toBe(vault.image);
    expect(migrate.entrypoint).toEqual(['/bin/sh', '/vault/volume-init.sh']);
    expect(migrate.volumes).toEqual([
      './infra/vault/volume-init.sh:/vault/volume-init.sh:ro',
      'vault-data:/vault/file',
      '${MAGNET_TLS_DIR:-./infra/tls/dev}/vault:/vault/tls',
    ]);
    // Only the volume-init and vault-init one-shots keep root; the server itself must not.
    const roots = Object.entries(services)
      .filter(([, s]) => (s as { user?: string }).user === '0:0')
      .map(([n]) => n)
      .filter((n) => n.startsWith('vault'));
    expect(roots.sort()).toEqual(['vault-init', 'vault-volume-init']);
    const init = services['vault-init'] as Service;
    expect(Object.fromEntries(envEntries(init)).VAULT_UNSEAL_FILE_OWNER).toBe('vault:vault');
  });

  it('serves Vault over TLS with the tls-init dev-CA cert; vault-init and the healthcheck use it (#819)', () => {
    const tlsMount = '${MAGNET_TLS_DIR:-./infra/tls/dev}/vault:/vault/tls';
    const migrate = services['vault-volume-init'] as Service;
    expect(migrate.depends_on?.['tls-init']).toEqual({
      condition: 'service_completed_successfully',
    });
    expect(services.vault?.volumes).toContain(`${tlsMount}:ro`);
    expect(JSON.stringify(services.vault?.healthcheck?.test)).toContain(
      'VAULT_ADDR=https://127.0.0.1:8210 VAULT_CACERT=/vault/tls/ca.crt vault status',
    );
    const init = services['vault-init'] as Service;
    expect(init.volumes).toContain(`${tlsMount}:ro`);
    const env = Object.fromEntries(envEntries(init));
    expect(env.VAULT_ADDR).toBe('https://vault:8210');
    expect(env.VAULT_CACERT).toBe('/vault/tls/ca.crt');
    // The server container's own auto-unseal (entrypoint.sh) uses the TLS listener too.
    const server = Object.fromEntries(envEntries(services.vault as Service));
    expect(server.VAULT_ADDR).toBe('https://127.0.0.1:8210');
    expect(server.VAULT_CACERT).toBe('/vault/tls/ca.crt');
    // Never switch verification off on the way.
    expect(composeText).not.toMatch(/VAULT_SKIP_VERIFY/);
  });

  it('publishes only Vault TLS 8210 on the bind address; the plain 8200 is not published (#819)', () => {
    const ports = (services.vault as Service & { ports?: string[] }).ports ?? [];
    expect(ports).toEqual(['${MAGNET_BIND_ADDR:-127.0.0.1}:8210:8210']);
  });

  it('starts every Temporal client only after temporal-init has created the namespace', () => {
    const clients = Object.entries(generated).filter(([, svc]) =>
      envEntries(svc).some(([key]) => key === 'TEMPORAL_ADDRESS'),
    );
    expect(clients.map(([name]) => name)).toContain('agent-worker');
    for (const [name, svc] of clients) {
      expect(svc.depends_on?.['temporal-init'], name).toEqual({
        condition: 'service_completed_successfully',
      });
    }
    expect(services['temporal-init']?.depends_on?.temporal).toEqual({
      condition: 'service_healthy',
    });
  });

  it('model-gateway, oauth-broker and egress-proxy reach Vault over TLS and trust only the dev CA (#819)', () => {
    for (const name of ['model-gateway', 'oauth-broker', 'egress-proxy']) {
      const env = Object.fromEntries(envEntries(generated[name] as Service));
      expect(env.VAULT_ADDR, name).toBe('https://vault:8210');
      // The CA is the mTLS bundle tls-init already mounts; its dev CA signed Vault's certificate.
      const bundle = '/var/run/magnet/tls/bundle.pem';
      if (name === 'model-gateway') expect(env.NODE_EXTRA_CA_CERTS, name).toBe(bundle);
      else expect(env.VAULT_CACERT, name).toBe(bundle);
      expect(generated[name]?.depends_on?.['vault-init']?.condition, name).toBe(
        'service_completed_successfully',
      );
    }
    // No Compose service talks plain HTTP to Vault any more (the 8200 listener is gone).
    expect(generatedText).not.toMatch(/http:\/\/vault:8200/);
    expect(generatedText).not.toMatch(/NODE_TLS_REJECT_UNAUTHORIZED/);
  });

  it('initialises and unseals Vault with a one-shot vault-init service', () => {
    const init = services['vault-init'] as
      (Service & { entrypoint?: string[]; depends_on?: string[]; restart?: string }) | undefined;
    expect(init?.entrypoint).toEqual(['/bin/sh', '/vault/init.sh']);
    expect(init?.depends_on).toContain('vault');
    expect(init?.restart).toBe('no');
    expect(init?.volumes).toContain('./infra/vault/init.sh:/vault/init.sh:ro');
    expect(init?.volumes).toContain(
      './infra/vault/magnet-services.hcl:/vault/magnet-services.hcl:ro',
    );
    expect(init?.volumes).toContain('vault-init-data:/vault/init');
    expect(envEntries(init as Service)).toContainEqual([
      'VAULT_DEV_ROOT_TOKEN',
      '${VAULT_DEV_ROOT_TOKEN:?set in .env}',
    ]);
    expect(services.vault?.volumes).toContain('vault-init-data:/vault/init:ro');
  });

  it('gives each Vault client its own token, which vault-init creates (#819, ADR 0002)', () => {
    const tokens: Record<string, string> = {
      'model-gateway': 'VAULT_MODEL_GATEWAY_TOKEN',
      'oauth-broker': 'VAULT_OAUTH_BROKER_TOKEN',
      'egress-proxy': 'VAULT_EGRESS_PROXY_TOKEN',
    };
    const init = services['vault-init'] as Service;
    expect(init.volumes).toContain('./infra/vault/policies:/vault/policies:ro');
    for (const [name, variable] of Object.entries(tokens)) {
      expect(envEntries(generated[name] as Service), name).toContainEqual([
        'VAULT_TOKEN',
        `\${${variable}:?set in .env}`,
      ]);
      expect(envEntries(init)).toContainEqual([variable, `\${${variable}:?set in .env}`]);
      expect(envText).toMatch(new RegExp(`^${variable}=$`, 'm'));
    }
    // No service gets the deprecated shared token, and no two services share a VAULT_TOKEN.
    const used: string[] = [];
    for (const [name, svc] of Object.entries(allServices)) {
      const token = envEntries(svc).find(([k]) => k === 'VAULT_TOKEN')?.[1];
      if (token === undefined) continue;
      expect(token, name).not.toContain('VAULT_DEV_ROOT_TOKEN');
      used.push(token);
    }
    expect(new Set(used).size).toBe(used.length);
  });

  it('passes VAULT_SERVICES_TOKEN_TTL to vault-init only, defaulting to the old 87600h, and documents it', () => {
    expect(envEntries(services['vault-init'] as Service)).toContainEqual([
      'VAULT_SERVICES_TOKEN_TTL',
      '${VAULT_SERVICES_TOKEN_TTL:-87600h}',
    ]);
    for (const [name, svc] of Object.entries(allServices)) {
      if (name === 'vault-init') continue;
      expect(
        envEntries(svc).map(([k]) => k),
        name,
      ).not.toContain('VAULT_SERVICES_TOKEN_TTL');
    }
    expect(envText).toMatch(/^VAULT_SERVICES_TOKEN_TTL=$/m);
  });

  it('passes VAULT_SERVICES_TOKEN_MAX_TTL to vault-init only, defaulting to 87600h, and documents it', () => {
    expect(envEntries(services['vault-init'] as Service)).toContainEqual([
      'VAULT_SERVICES_TOKEN_MAX_TTL',
      '${VAULT_SERVICES_TOKEN_MAX_TTL:-87600h}',
    ]);
    for (const [name, svc] of Object.entries(allServices)) {
      if (name === 'vault-init') continue;
      expect(
        envEntries(svc).map(([k]) => k),
        name,
      ).not.toContain('VAULT_SERVICES_TOKEN_MAX_TTL');
    }
    expect(envText).toMatch(/^VAULT_SERVICES_TOKEN_MAX_TTL=$/m);
  });

  it('makes services that depend on vault wait for vault-init to complete', () => {
    for (const [name, svc] of Object.entries(generated)) {
      const deps = (svc as { depends_on?: Record<string, { condition: string }> }).depends_on ?? {};
      expect(deps, name).not.toHaveProperty('vault');
    }
    const gateway = generated['model-gateway'] as {
      depends_on?: Record<string, { condition: string }>;
    };
    expect(gateway.depends_on?.['vault-init']).toEqual({
      condition: 'service_completed_successfully',
    });
  });

  it('re-applies the role bootstrap on every up with a one-shot db-bootstrap that gates migrate (#299)', () => {
    const boot = services['db-bootstrap'] as
      | (Service & {
          entrypoint?: string[];
          depends_on?: Record<string, { condition: string }>;
          restart?: string;
        })
      | undefined;
    expect(boot?.restart).toBe('no');
    expect(boot?.depends_on?.postgres).toEqual({ condition: 'service_healthy' });
    expect(boot?.volumes).toContain(
      './infra/postgres/init/01-databases.sh:/bootstrap/01-databases.sh:ro',
    );
    expect(boot?.entrypoint?.join(' ')).toContain('/bootstrap/01-databases.sh');
    // Runs as the superuser over TCP, with every variable the script requires.
    const env = Object.fromEntries(envEntries(boot as Service));
    expect(env.PGHOST).toBe('postgres');
    expect(env.PGPASSWORD).toContain('${POSTGRES_PASSWORD');
    expect(env.POSTGRES_USER).toContain('${POSTGRES_USER');
    const required = read('./postgres/init/01-databases.sh').match(/[A-Z_]+_DB_PASSWORD(?=:\?)/g);
    for (const name of new Set(required)) expect(env, name).toHaveProperty(name);
    const migrate = generated.migrate as { depends_on?: Record<string, { condition: string }> };
    expect(migrate.depends_on?.['db-bootstrap']).toEqual({
      condition: 'service_completed_successfully',
    });
  });

  it('mounts the spire-server volume at its data_dir, a path the image owns', () => {
    const conf = read('../infra/spire/server.conf');
    const dataDir = /data_dir\s*=\s*"([^"]+)"/.exec(conf)?.[1] ?? '';
    // /opt/spire/data is absent from the image: Docker makes that mount root-owned and the
    // non-root server cannot mkdir inside it. /var/lib/spire/server is pre-created for uid 1000.
    expect(dataDir).toBe('/var/lib/spire/server');
    expect(services['spire-server']?.volumes).toContain(`spire-server-data:${dataDir}`);
    const paths = [/connection_string\s*=\s*"([^"]+)"/, /keys_path\s*=\s*"([^"]+)"/];
    for (const pattern of paths) {
      expect(pattern.exec(conf)?.[1]?.startsWith(`${dataDir}/`)).toBe(true);
    }
  });

  it('shares the SPIRE sockets with the node-service uid via a setgid group, never world-writable', () => {
    // node-service.Dockerfile runs agent-worker and agent-runtime as app 10001:10001. The sockets are
    // created by root (agent) and uid 1000 (server) with a 0770 mode, so group 10001 on a setgid
    // parent directory is what lets those services connect.
    const dockerfile = read('../deploy/docker/node-service.Dockerfile');
    const appGid = /USER (\d+):\d+/.exec(dockerfile)?.[1] ?? '';
    const init = services['spire-socket-init'];
    const script = (init?.command ?? []).join(' ');
    expect(script).toContain(`chgrp ${appGid}`);
    expect(script).toContain('chmod 2770');
    expect(script).not.toMatch(/777|o\+w|a\+w/);
    const socketVolumes = ['spire-agent-admin', 'spire-server-socket'];
    for (const volume of socketVolumes) {
      expect(init?.volumes?.some((v) => v.startsWith(`${volume}:`))).toBe(true);
    }
    for (const name of ['spire-server', 'spire-agent']) {
      expect(services[name]?.depends_on?.['spire-socket-init']?.condition).toBe(
        'service_completed_successfully',
      );
    }
  });

  it('keeps the Docker socket and the host PID namespace on spire-agent alone, and says why (#819)', () => {
    type Hardened = Service & { pid?: string; security_opt?: string[] };
    const all = allServices as Record<string, Hardened>;
    const withSocket = Object.keys(all).filter((n) =>
      (all[n]?.volumes ?? []).some((v) => v.includes('docker.sock')),
    );
    const withHostPid = Object.keys(all).filter((n) => all[n]?.pid === 'host');
    expect(withSocket).toEqual(['spire-agent']);
    expect(withHostPid).toEqual(['spire-agent']);
    // The accepted-risk note sits directly above the service, so the next edit sees it.
    expect(composeText).toMatch(/ACCEPTED RISK \(#819\)[^]*?\n {2}spire-agent:\n/);
    expect(read('../infra/spire/agent.conf')).toContain('docker_socket_path');
    // The image that holds the socket is pinned by digest, and the decision is in the release notes.
    expect(all['spire-agent']?.image).toMatch(
      /^ghcr\.io\/spiffe\/spire-agent:[\w.]+@sha256:[0-9a-f]{64}$/,
    );
    const notes = read('../docs/release-notes.md');
    expect(notes).toContain('Compose `spire-agent` keeps the Docker socket: accepted risk');
    expect(notes).toContain('issuecomment-7217235053');
  });

  it('gives spire-server an exec-form healthcheck', () => {
    const test = services['spire-server']?.healthcheck?.test ?? [];
    expect(test[0]).toBe('CMD');
    expect(test).toContain('/opt/spire/bin/spire-server');
  });

  it('sources secret-like env values from variables', () => {
    for (const [name, svc] of Object.entries(allServices)) {
      for (const [key, value] of envEntries(svc)) {
        // File paths under /var/run/magnet (mTLS PEMs, signing key dir) are not secret values.
        if (value.startsWith('/var/run/magnet/')) continue;
        // Keycloak's https certificate and key files (tls-init, mounted at /opt/keycloak/tls; #919, #933), same rule.
        if (name === 'keycloak' && value.startsWith('/opt/keycloak/tls/')) continue;
        // Plain endpoint URLs (e.g. EGRESS_KEYS_URL, the mTLS endpoint policy-guard pushes signing keys to) carry no credentials.
        if (key.endsWith('_URL') && /^https?:\/\/[^@/]+(\/|$)/.test(value)) continue;
        // The S3 access key id is the fixed, non-secret name of the service's MinIO user.
        if (key === 'SHARED_FILES_S3_ACCESS_KEY') continue;
        if (/PASSWORD|TOKEN|SECRET|KEY/.test(key)) expect(value, `${name}.${key}`).toContain('${');
      }
    }
  });

  it('declares every referenced variable in .env.example', () => {
    const text = `${composeText}\n${generatedText}`.replace(/\$\$\{/g, '');
    const refs = [...text.matchAll(/\$\{([A-Z0-9_]+)/g)].map((m) => m[1]);
    // Set by deploy/compose/production.env, documented as comment lines in .env.example.
    const declared = [
      ...envLines().map((l) => l.split('=')[0]),
      'MAGNET_NODE_ENV',
      'MAGNET_INSECURE_DEV_AUTH',
      'MAGNET_KEYCLOAK_COMMAND',
      'KC_ALLOW_WEAKER',
      // PQC-5c: documented as comment lines in .env.example (see infra/compose-database-tls.test.ts).
      'MAGNET_PG_SSL',
      'MAGNET_PG_SSL_GROUPS',
      'MAGNET_DB_SSLMODE',
      'MAGNET_PG_HBA_FILE', // PQC-5d: same, see infra/postgres-hba.test.ts
      // PQC-3: optional switch for the Rust services (`classical` drops the hybrid group); unset by default.
      'MAGNET_TLS_KX',
    ];
    for (const ref of refs) expect(declared, ref).toContain(ref);
  });

  it('has no literal secrets in .env.example', () => {
    for (const line of envLines()) expect(line, line).toMatch(/^[A-Z0-9_]+=$/);
  });

  it('does not redeclare top-level resources of an included file (Compose v2.38 rejects them)', () => {
    const top = parse(composeText) as Record<string, Record<string, unknown> | string[]>;
    const included = (top.include as string[]).map(
      (file) => parse(read(`../${file}`)) as Record<string, Record<string, unknown> | undefined>,
    );
    for (const kind of ['volumes', 'networks', 'configs', 'secrets']) {
      const own = Object.keys((top[kind] as Record<string, unknown> | undefined) ?? {});
      for (const doc of included) {
        for (const key of own)
          expect(Object.keys(doc[kind] ?? {}), `${kind}.${key}`).not.toContain(key);
      }
    }
  });
});

describe('compose-only privileges and mounts (generator)', () => {
  type Svc = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  type Out = { services: Record<string, Svc>; volumes?: Record<string, unknown> };
  const base = (loadServices() as Svc[]).find((s) => s.name === 'platform-api') as Svc;
  const withCompose = (compose: Record<string, unknown>): Svc => ({
    ...base,
    compose: { ...base.compose, ...compose },
  });
  const render = (svc: Svc): Out => parse(renderCompose([svc])) as Out;
  const rendered = (compose: Record<string, unknown>): Svc =>
    render(withCompose(compose)).services['platform-api'] as Svc;
  const accepts = (compose: Record<string, unknown>): boolean => {
    try {
      validateSchema({ services: [withCompose(compose)] });
      return true;
    } catch {
      return false;
    }
  };

  it('accepts privileged, devices, volumes and target; rejects wrong types', () => {
    const ok = { privileged: true, devices: ['/dev/fuse'], volumes: ['v:/d'], target: 'dev' };
    expect(accepts(ok)).toBe(true);
    expect(accepts({ privileged: 'yes' })).toBe(false);
    expect(accepts({ devices: '/dev/fuse' })).toBe(false);
    expect(accepts({ volumes: [1] })).toBe(false);
    expect(accepts({ target: 5 })).toBe(false);
  });

  it('renders privileged, devices and the build target', () => {
    const block = rendered({ privileged: true, devices: ['/dev/fuse:/dev/fuse'], target: 'dev' });
    expect(block.privileged).toBe(true);
    expect(block.devices).toEqual(['/dev/fuse:/dev/fuse']);
    expect(block.build.target).toBe('dev');
  });

  it('omits the fields when unset', () => {
    const block = rendered({});
    for (const key of ['privileged', 'devices']) expect(block).not.toHaveProperty(key);
    expect(block.build).not.toHaveProperty('target');
    expect(render(base).volumes).toBeUndefined();
  });

  it('appends extra volumes after the generated mounts and declares named volumes once', () => {
    const svc = withCompose({
      tls: { prefix: 'GUARD', mountPath: '/var/run/magnet/tls' },
      volumes: [
        'data:/var/lib/data',
        'data:/other:ro',
        './local:/l',
        '/abs:/a:ro',
        '${DIR:-../../x}:/x:ro',
      ],
    });
    const out = render({ ...svc, helmMtls: undefined, mtls: undefined });
    const mounts = out.services['platform-api'].volumes as string[];
    expect(mounts[0]).toContain('/var/run/magnet/tls:ro');
    expect(mounts.slice(1)).toEqual(svc.compose.volumes);
    expect(out.volumes).toEqual({ data: {} });
  });

  const issuerFiles = [
    { mountPath: '/var/run/magnet/ca', path: 'magnet/platform-api/ca', keys: ['ca.crt', 'ca.key'] },
  ];

  it('mounts compose.secretFiles like secretFiles and waits for tls-init', () => {
    expect(accepts({ secretFiles: issuerFiles })).toBe(true);
    expect(accepts({ secretFiles: [{ mountPath: 'rel', path: 'x', keys: [] }] })).toBe(false);
    const svc = withCompose({ secretFiles: issuerFiles, tls: undefined });
    const block = render({ ...svc, helmMtls: undefined }).services['platform-api'];
    expect(block.volumes).toEqual([
      '${MAGNET_TLS_DIR:-../../infra/tls/dev}/platform-api/ca:/var/run/magnet/ca:ro',
    ]);
    expect(block.depends_on['tls-init']).toEqual({ condition: 'service_completed_successfully' });
  });

  it('waits for a docker-compose.yml one-shot named in dependsOn to complete', () => {
    const block = rendered({ dependsOn: ['computer-cold-tier-init'] });
    expect(block.depends_on['computer-cold-tier-init']).toEqual({
      condition: 'service_completed_successfully',
    });
  });

  it('leaves the Helm output identical', () => {
    const plain = renderHelm([base]);
    const extra = {
      privileged: true,
      devices: ['/dev/fuse'],
      volumes: ['v:/d'],
      target: 'dev',
      secretFiles: issuerFiles,
    };
    expect(renderHelm([withCompose(extra)])).toBe(plain);
  });

  describe('optionalCaFile', () => {
    const caFile = { env: 'PLATFORM_EXTRA_CA_CERTS', mountPath: '/etc/magnet/extra-ca.pem' };
    const withCa = { ...base, optionalCaFile: caFile };
    const acceptsCa = (optionalCaFile: unknown): boolean => {
      try {
        validateSchema({ services: [{ ...base, optionalCaFile }] });
        return true;
      } catch {
        return false;
      }
    };

    it('accepts env + file mountPath and rejects malformed or unknown fields', () => {
      expect(acceptsCa(caFile)).toBe(true);
      expect(acceptsCa({ env: caFile.env })).toBe(false);
      expect(acceptsCa({ ...caFile, env: 'lower' })).toBe(false);
      expect(acceptsCa({ ...caFile, mountPath: 'rel/ca.pem' })).toBe(false);
      expect(acceptsCa({ ...caFile, mountPath: '/etc/magnet/' })).toBe(false);
      expect(acceptsCa({ ...caFile, key: 'ca.key' })).toBe(false);
    });

    it('mounts the host file read-only and sets env only when the host-path variable is set', () => {
      const plain = render(base).services['platform-api'] as Svc;
      const block = render(withCa).services['platform-api'] as Svc;
      expect(block.volumes).toEqual([
        ...(plain.volumes ?? []),
        '${PLATFORM_EXTRA_CA_CERTS_HOST_PATH:-/dev/null}:/etc/magnet/extra-ca.pem:ro',
      ]);
      expect(block.environment.PLATFORM_EXTRA_CA_CERTS).toBe(
        '${PLATFORM_EXTRA_CA_CERTS_HOST_PATH:+/etc/magnet/extra-ca.pem}',
      );
      const rest = { ...block.environment };
      delete rest.PLATFORM_EXTRA_CA_CERTS;
      expect({ ...block, volumes: plain.volumes, environment: rest }).toEqual(plain);
    });

    it('carries the declaration into Helm values, off (no configMap) by default', () => {
      const values = (text: string) =>
        (parse(text) as { services: Record<string, Svc> }).services['platform-api'] as Svc;
      const plain = values(renderHelm([base]));
      const { optionalCaFile, ...rest } = values(renderHelm([withCa]));
      expect(optionalCaFile).toEqual({ ...caFile, configMap: '', key: '' });
      expect(rest).toEqual(plain);
    });

    it('rejects a service that also sets the env var itself', () => {
      expect(optionalCaFileErrors(withCa)).toEqual([]);
      expect(optionalCaFileErrors(base)).toEqual([]);
      const clash = { ...withCa, helmEnv: { ...base.helmEnv, [caFile.env]: '/x' } };
      expect(optionalCaFileErrors(clash)).toEqual([
        `platform-api: helmEnv sets ${caFile.env}, which optionalCaFile owns`,
      ]);
    });
  });
});
