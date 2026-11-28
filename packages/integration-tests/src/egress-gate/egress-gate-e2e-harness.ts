/**
 * Harness of the egress gate end-to-end test. Real egress-proxy and policy-guard binaries as child
 * processes, talking gRPC over mutual TLS with test-generated certificates, against the migrated
 * `_test` database. Beside them, in this process: the real agent-registry Principals and UserDirectory
 * handlers over mTLS (the Guard's ownership check and user lookup), a JWKS endpoint for real signed
 * user tokens, and the DecideApproval client. The Guard's other peers (tool risk, executor, judge,
 * key push, Temporal) point at a closed port: CheckEgress, RaiseEgressApproval and a card's decision
 * do not need them, and a failed Temporal signal after a committed decision is only logged.
 */
import { createServer } from 'node:http';
import { ApprovalScope, PolicyGuard } from '@magnet/guard-proto';
import { createPool, withUserContext } from '@magnet/db';
import { createGrpcClient, createLogger, startGrpcServer } from '@magnet/service-kit';
import type { GrpcServer } from '@magnet/service-kit';
import { listenEphemeral, testSigningKey } from '@magnet/service-kit/testing';
import type { EphemeralServer, TestSigningKey } from '@magnet/service-kit/testing';
import type pg from 'pg';
import { ulid } from 'ulid';
import { registerPrincipals } from '../../../../services/agent-registry/src/principals.js';
import { registerUsers } from '../../../../services/agent-registry/src/users.js';
import { generatePki } from './egress-gate-e2e-pki.js';
import type { Leaf, Pki } from './egress-gate-e2e-pki.js';
import { buildBinaries, freePort, startProcess, waitReady } from './egress-gate-e2e-processes.js';
import type { Binaries, ServiceProcess } from './egress-gate-e2e-processes.js';
import { startUpstream } from './egress-gate-e2e-upstream.js';
import type { Upstream } from './egress-gate-e2e-upstream.js';

const LOOPBACK = '127.0.0.1';
const ISSUER = 'https://idp.egress-gate.test';
const AUDIENCE = 'magnet-egress-gate-e2e';
const NAMESPACE = 'default';
const REGISTRY_ROLE = 'registry_service';
/** Account cap passed to ensure_user when seeding: far above any account count (the default is 1). */
const SEED_ACCOUNT_CAP = 1_000_000;

/** A gate mode of either binary. */
export type GateMode = 'off' | 'shadow' | 'enforce';

/** A running policy-guard. */
export interface GuardHandle {
  process: ServiceProcess;
  /** `https://127.0.0.1:<grpc port>`. */
  url: string;
}

/** A running egress-proxy. */
export interface ProxyHandle {
  process: ServiceProcess;
  /** Port of the guest-VM listener. */
  vmPort: number;
}

/** A user, their agent and the OIDC subject behind them. */
export interface SeededAgent {
  userId: string;
  agentId: string;
  subject: string;
  /** Id of the agent's task. */
  taskId: string;
}

/** A row of policy.approval, as the test reads it. */
export interface CardRow {
  id: string;
  status: string;
  destination_gate: boolean;
  origin: unknown;
  action_hash: string;
  destination: string;
}

/** Everything shared by the test's stacks. */
export interface World {
  binaries: Binaries;
  pki: Pki;
  upstream: Upstream;
  databaseUrl: string;
  dbPassword: string;
  /** Pool of the DATABASE_URL login: the role the Guard itself runs as. */
  pool: pg.Pool;
  registryPool: pg.Pool;
  registry: GrpcServer;
  jwks: EphemeralServer;
  signer: TestSigningKey;
  closedPort: number;
  /** Every process started, killed by {@link stopWorld}. */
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

/**
 * Build the binaries and start everything every stack shares. Any missing dependency throws.
 * @param cleanups - receives what to undo, so a failure part way leaves nothing behind.
 * @returns the world.
 */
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

/**
 * Start the shared world.
 * @returns the world; pair with {@link stopWorld}.
 * @throws Error when cargo, openssl, docker or the database is missing.
 */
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

/**
 * Kill every child process and undo the world.
 * @param world - the world; undefined when {@link startWorld} failed.
 */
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

/**
 * Start a real policy-guard and wait until it serves.
 * @param world - the world.
 * @param mode - its GATE_MODE.
 * @returns the running Guard.
 */
export async function startGuard(world: World, mode: GateMode): Promise<GuardHandle> {
  const ports = { health: await freePort(), grpc: await freePort() };
  const env = guardEnv(world, mode, ports);
  const proc = startProcess('policy-guard', world.binaries.policyGuard, env, [world.dbPassword]);
  world.processes.push(proc);
  await waitReady(proc, ports);
  return { process: proc, url: `https://${LOOPBACK}:${String(ports.grpc)}` };
}

/** What a proxy is started with. */
export interface ProxyOptions {
  mode: GateMode;
  guardUrl: string;
  /** Its client and server identity; the egress-proxy leaf unless a test says otherwise. */
  workload?: string;
}

/**
 * Start a real egress-proxy with its VM listener and wait until it serves.
 * @param world - the world.
 * @param options - gate mode, Guard URL and identity.
 * @returns the running proxy.
 */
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

async function insertTask(world: World, seeded: SeededAgent, status: string, run: string | null) {
  await withUserContext(world.pool, seeded.userId, (client) =>
    client.query(
      `INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth, status, run_id)
       VALUES ($1, $2, $3, 'normal', 0, $4, $5)`,
      [seeded.taskId, seeded.agentId, seeded.userId, status, run],
    ),
  );
}

/**
 * A fresh, approved user with an agent in the registry and one task. The user is created through
 * `registry.ensure_user` with a verified admin e-mail, the product's own path to an approved
 * account, and an explicit account cap far above any account count (no cap means 1, 0250).
 * @param world - the world.
 * @param task - the task's status and whether it belongs to a run.
 * @param task.status - runtime.task status.
 * @param task.inRun - false leaves run_id NULL.
 * @returns the ids.
 */
export async function seedAgent(
  world: World,
  task: { status: string; inRun: boolean } = { status: 'running', inRun: true },
): Promise<SeededAgent> {
  const subject = `egress-gate-${ulid().toLowerCase()}`;
  const found = await world.registryPool.query<{ id: string; status: string }>(
    'SELECT id, status FROM registry.ensure_user($1, $2, $3, $4, $5, $6, $7, $8, $9)',
    [
      ...[ulid(), ISSUER, subject, subject.slice(-20), `${subject}@egress-gate.test`, true],
      ...[null, true, SEED_ACCOUNT_CAP],
    ],
  );
  const userId = found.rows[0]?.id;
  if (userId === undefined) throw new Error('ensure_user returned no row');
  const status = found.rows[0]?.status;
  if (status !== 'approved') {
    throw new Error(`ensure_user left the e2e user ${status ?? 'without a status'}, not approved`);
  }
  const seeded = { userId, agentId: ulid(), subject, taskId: ulid() };
  await withUserContext(world.registryPool, userId, (client) =>
    client.query('INSERT INTO registry.agent (id, owner_id) VALUES ($1, $2)', [
      seeded.agentId,
      userId,
    ]),
  );
  await insertTask(world, seeded, task.status, task.inRun ? ulid() : null);
  return seeded;
}

/**
 * Finish the agent's task, which ends its run and with it any run grant.
 * @param world - the world.
 * @param seeded - the agent.
 */
export async function finishTask(world: World, seeded: SeededAgent): Promise<void> {
  await withUserContext(world.pool, seeded.userId, (client) =>
    client.query(`UPDATE runtime.task SET status = 'done' WHERE id = $1`, [seeded.taskId]),
  );
}

/**
 * The agent's approval rows.
 * @param world - the world.
 * @param seeded - the agent.
 * @returns every card of the agent, in any status.
 */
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

/**
 * Decide a card through the real DecideApproval, as platform-api calls it: over mTLS as
 * `/platform-api`, with a real signed user token the Guard checks against the JWKS.
 * @param world - the world.
 * @param guard - the Guard.
 * @param seeded - the deciding user's agent.
 * @param card - the card.
 * @param decision - the decision and its scope.
 * @param decision.approve - true to approve, false to deny.
 * @param decision.scope - the scope the request names.
 */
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

/**
 * Approve a card for the run.
 * @param world - the world.
 * @param guard - the Guard.
 * @param seeded - the deciding user's agent.
 * @param card - the card.
 */
export async function approveForRun(
  world: World,
  guard: GuardHandle,
  seeded: SeededAgent,
  card: CardRow,
): Promise<void> {
  await decideCard(world, guard, seeded, card, { approve: true, scope: ApprovalScope.RUN });
}
