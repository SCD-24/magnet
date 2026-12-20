import { createServer } from 'node:http';
import { ApprovalScope, PolicyGuard } from '@magnet/guard-proto';
import { createPool, withUserContext } from '@magnet/db';
import { createGrpcClient, createLogger, startGrpcServer } from '@magnet/service-kit';
import type { GrpcServer } from '@magnet/service-kit';
import { listenEphemeral, testSigningKey } from '@magnet/service-kit/testing';
import type { EphemeralServer, TestSigningKey } from '@magnet/service-kit/testing';
import type pg from 'pg';
import { registerPrincipals } from '../../../../services/agent-registry/src/principals.js';
import { registerUsers } from '../../../../services/agent-registry/src/users.js';
import { generatePki } from './egress-gate-e2e-pki.js';
import type { Leaf, Pki } from './egress-gate-e2e-pki.js';
import { buildBinaries, freePort, startProcess, waitReady } from './egress-gate-e2e-processes.js';
import type { Binaries, ServiceProcess } from './egress-gate-e2e-processes.js';
import type { SeededAgent } from './egress-gate-e2e-seed-harness.js';
import { startUpstream } from './egress-gate-e2e-upstream.js';
import type { Upstream } from './egress-gate-e2e-upstream.js';

const LOOPBACK = '127.0.0.1';
export const ISSUER = 'https://idp.egress-gate.test';
const AUDIENCE = 'magnet-egress-gate-e2e';
const NAMESPACE = 'default';
const REGISTRY_ROLE = 'registry_service';

export type GateMode = 'off' | 'shadow' | 'enforce';

export interface GuardHandle {
  process: ServiceProcess;
  url: string;
}

export interface ProxyHandle {
  process: ServiceProcess;
  vmPort: number;
}

export interface CardRow {
  id: string;
  status: string;
  destination_gate: boolean;
  origin: unknown;
  action_hash: string;
  destination: string;
}

export interface World {
  binaries: Binaries;
  pki: Pki;
  upstream: Upstream;
  databaseUrl: string;
  dbPassword: string;
  pool: pg.Pool;
  registryPool: pg.Pool;
  registry: GrpcServer;
  jwks: EphemeralServer;
  signer: TestSigningKey;
  closedPort: number;
  processes: ServiceProcess[];
}

function requireDatabaseUrl(): string {
  const url = process.env['DATABASE_URL'];
  if (url === undefined || url === '') {
    throw new Error('the egress gate e2e test needs DATABASE_URL (a migrated _test database)');
  }
  return url;
}

function registryPoolOf(url: string): pg.Pool {
  const pool = createPool(url);
  pool.on('connect', (client) => void client.query(`SET ROLE ${REGISTRY_ROLE}`));
  return pool;
}

async function startJwks(signer: TestSigningKey): Promise<EphemeralServer> {
  const body = JSON.stringify(await signer.jwks());
  const server = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(body);
  });
  return listenEphemeral(server);
}

function startRegistry(pki: Pki, pool: pg.Pool): Promise<GrpcServer> {
  const { cert, key, ca } = pki.leaf('agent-registry');
  return startGrpcServer({
    service: 'agent-registry-egress-gate-e2e',
    port: 0,
    host: LOOPBACK,
    logger: createLogger('egress-gate-e2e', 'error'),
    tls: { cert, key, ca },
    routes: (router) => {
      registerPrincipals(router, pool);
      registerUsers(router, pool);
    },
  });
}

async function assembleWorld(cleanups: (() => Promise<void> | void)[]): Promise<World> {
  const databaseUrl = requireDatabaseUrl();
  const binaries = await buildBinaries();
  const pki = generatePki();
  cleanups.push(() => pki.remove());
  const upstream = await startUpstream();
  cleanups.push(() => upstream.stop());
  const pool = createPool(databaseUrl);
  const registryPool = registryPoolOf(databaseUrl);
  cleanups.push(
    () => pool.end(),
    () => registryPool.end(),
  );
  const registry = await startRegistry(pki, registryPool);
  cleanups.push(() => registry.close());
  const signer = await testSigningKey();
  const jwks = await startJwks(signer);
  cleanups.push(() => jwks.close());
  const dbPassword = decodeURIComponent(new URL(databaseUrl).password);
  const closedPort = await freePort();
  const processes: ServiceProcess[] = [];
  const shared = { binaries, pki, upstream, databaseUrl, dbPassword, pool, registryPool };
  return { ...shared, registry, jwks, signer, closedPort, processes };
}

async function unwind(cleanups: (() => Promise<void> | void)[]): Promise<void> {
  const results = await Promise.allSettled(cleanups.reverse().map((undo) => undo()));
  const failed = results.find((r) => r.status === 'rejected');
  if (failed !== undefined) throw (failed as PromiseRejectedResult).reason;
}

const worldCleanups = new WeakMap<World, (() => Promise<void> | void)[]>();

export async function startWorld(): Promise<World> {
  const cleanups: (() => Promise<void> | void)[] = [];
  try {
    const world = await assembleWorld(cleanups);
    worldCleanups.set(world, cleanups);
    return world;
  } catch (error) {
    await unwind(cleanups).catch(() => undefined);
    throw error;
  }
}

export async function stopWorld(world: World | undefined): Promise<void> {
  if (world === undefined) return;
  await Promise.all(world.processes.map((proc) => proc.kill()));
  await unwind(worldCleanups.get(world) ?? []);
}

function baseEnv(): NodeJS.ProcessEnv {
  return { PATH: process.env['PATH'] ?? '', LOG_LEVEL: 'info' };
}

function tlsEnv(prefix: string, leaf: Leaf): NodeJS.ProcessEnv {
  return {
    [`${prefix}_TLS_CERT`]: leaf.certPath,
    [`${prefix}_TLS_KEY`]: leaf.keyPath,
    [`${prefix}_TLS_BUNDLE`]: leaf.bundlePath,
  };
}

function guardEnv(world: World, mode: GateMode, ports: { health: number; grpc: number }) {
  const closed = `https://${LOOPBACK}:${String(world.closedPort)}`;
  const registry = `https://${LOOPBACK}:${String(world.registry.port)}`;
  return {
    ...baseEnv(),
    ...tlsEnv('GUARD', world.pki.leaf('policy-guard')),
    PORT: String(ports.health),
    GRPC_PORT: String(ports.grpc),
    GATE_MODE: mode,
    DATABASE_URL: world.databaseUrl,
    PRINCIPALS_URL: registry,
    USER_DIRECTORY_URL: registry,
    TOOL_RISK_URL: closed,
    EXECUTOR_URL: closed,
    INTENT_JUDGE_URL: closed,
    EGRESS_KEYS_URL: closed,
    GUARD_SIGNING_KEY_DIR: world.pki.signingKeyDir,
    OIDC_ISSUER: ISSUER,
    OIDC_AUDIENCE: AUDIENCE,
    OIDC_JWKS_URL: `${world.jwks.url}/certs`,
    TEMPORAL_ADDRESS: `${LOOPBACK}:${String(world.closedPort)}`,
    TEMPORAL_NAMESPACE: NAMESPACE,
  };
}

export async function startGuard(world: World, mode: GateMode): Promise<GuardHandle> {
  const ports = { health: await freePort(), grpc: await freePort() };
  const env = guardEnv(world, mode, ports);
  const proc = startProcess('policy-guard', world.binaries.policyGuard, env, [world.dbPassword]);
  world.processes.push(proc);
  await waitReady(proc, ports);
  return { process: proc, url: `https://${LOOPBACK}:${String(ports.grpc)}` };
}

export interface ProxyOptions {
  mode: GateMode;
  guardUrl: string;
  workload?: string;
}

export async function startProxy(world: World, options: ProxyOptions): Promise<ProxyHandle> {
  const ports = { health: await freePort(), grpc: await freePort() };
  const [proxyPort, vmPort] = [await freePort(), await freePort()];
  const proc = startProcess('egress-proxy', world.binaries.egressProxy, {
    ...baseEnv(),
    ...tlsEnv('EGRESS', world.pki.leaf(options.workload ?? 'egress-proxy')),
    PORT: String(ports.health),
    GRPC_PORT: String(ports.grpc),
    PORT_PROXY: String(proxyPort),
    EGRESS_VM_PROXY_PORT: String(vmPort),
    EGRESS_VM_GATE_MODE: options.mode,
    GUARD_URL: options.guardUrl,
  });
  world.processes.push(proc);
  await waitReady(proc, ports);
  return { process: proc, vmPort };
}

export async function cardsOf(world: World, seeded: SeededAgent): Promise<CardRow[]> {
  const rows = await withUserContext(world.pool, seeded.userId, (client) =>
    client.query<CardRow>(
      `SELECT id, status, destination_gate, origin, encode(action_hash, 'hex') AS action_hash,
              action->>'destination' AS destination
       FROM policy.approval WHERE agent_id = $1`,
      [seeded.agentId],
    ),
  );
  return rows.rows;
}

export async function decideCard(
  world: World,
  guard: GuardHandle,
  seeded: SeededAgent,
  card: CardRow,
  decision: { approve: boolean; scope: ApprovalScope },
): Promise<void> {
  const { cert, key, ca } = world.pki.leaf('platform-api');
  const client = createGrpcClient(PolicyGuard, { baseUrl: guard.url, tls: { cert, key, ca } });
  const opts = { issuer: ISSUER, audience: AUDIENCE, subject: seeded.subject, expiresIn: '5m' };
  await client.decideApproval({
    approvalId: card.id,
    actionHash: card.action_hash,
    userOidcToken: await world.signer.sign({}, opts),
    ...decision,
  });
}

export async function approveForRun(
  world: World,
  guard: GuardHandle,
  seeded: SeededAgent,
  card: CardRow,
): Promise<void> {
  await decideCard(world, guard, seeded, card, { approve: true, scope: ApprovalScope.RUN });
}
