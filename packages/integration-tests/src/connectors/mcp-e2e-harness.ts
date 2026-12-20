import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConnectRouter } from '@connectrpc/connect';
import { createPool, withUserContext } from '@magnet/db';
import { Executor, PolicyGuard } from '@magnet/guard-proto';
import type { ExecuteRequest } from '@magnet/guard-proto';
import { createGrpcClient, createLogger, startGrpcServer } from '@magnet/service-kit';
import type { GrpcServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { ensureDevTls } from '../../../../scripts/dev-all-tls.mjs';
import { registerPrincipals } from '../../../../services/agent-registry/src/principals.js';
import { registerUsers } from '../../../../services/agent-registry/src/users.js';
import { configSchema } from '../../../../services/connector-runner/src/config.js';
import { start as startRunner } from '../../../../services/connector-runner/src/main.js';
import type { Leaf } from '../egress-gate/egress-gate-e2e-pki.js';
import {
  buildBinaries,
  freePort,
  startProcess,
  waitReady,
  waitUntil,
} from '../egress-gate/egress-gate-e2e-processes.js';
import type { Binaries, ServiceProcess } from '../egress-gate/egress-gate-e2e-processes.js';
import { startVault } from './mcp-e2e-vault.js';

const LOOPBACK = '127.0.0.1';
const ISSUER = 'https://idp.mcp-e2e.test';
const REGISTRY_ROLE = 'registry_service';
const GUARD = 'policy-guard';
const SIGNING_DIR = 'guard-keys';
const KEY_PUSH_MS = 30_000;
const SECRET_BYTES = 24;
const HELD_RESULT = new TextEncoder().encode('{"tools":[]}');
const SERVERS = [GUARD, 'egress-proxy', 'connector-runner', 'agent-registry'];
const WORKLOADS = [...SERVERS, 'tool-mcp-registry', 'platform-api'];

export const MCP_TOOL_ID = 'mcp_e2e';
export const MCP_GRANT_ACTIONS = ['echo', 'write'];
export const CREDENTIAL_HANDLE = 'user.mcp-e2e';
export const DEF_VERSION = 1;

export interface McpTarget {
  port: number;
  endpoint: string;
  fakes: (router: ConnectRouter) => void;
}

export interface Relay {
  server: GrpcServer;
  seen: ExecuteRequest[];
  hold: boolean;
}

export interface World {
  leaf: (workload: string) => Leaf;
  pool: pg.Pool;
  userId: string;
  agentId: string;
  secret: string;
  relay: Relay;
  guard: ServiceProcess;
  proxy: ServiceProcess;
  guardUrl: string;
  runnerUrl: string;
  privatePort: number;
}

type Cleanups = (() => Promise<void> | void)[];

interface Ctx {
  binaries: Binaries;
  leaf: World['leaf'];
  signingKeyDir: string;
  databaseUrl: string;
  secrets: string[];
  closedPort: number;
}

interface Pools {
  pool: pg.Pool;
  registryPool: pg.Pool;
}

function manifestEntry(name: string): unknown {
  const prefix = name.toUpperCase().replaceAll(/[-/]/g, '_');
  const files = { CERT: 'tls.crt', KEY: 'tls.key', BUNDLE: 'ca.crt' };
  const env = Object.fromEntries(
    Object.entries(files).map(([k, f]) => [`${prefix}_TLS_${k}`, `/tls/${f}`]),
  );
  const signing = [{ mountPath: `/${SIGNING_DIR}`, keys: ['e2e.pem', 'e2e.json'] }];
  return {
    name,
    mtls: { prefix, mountPath: '/tls' },
    env,
    secretFiles: name === GUARD ? signing : [],
  };
}

function readLeaf(dir: string, workload: string): Leaf {
  const path = (file: string) => join(dir, workload, file);
  const [certPath, keyPath, bundlePath] = [path('tls.crt'), path('tls.key'), path('ca.crt')];
  const read = (p: string) => readFileSync(p, 'utf8');
  const pems = { cert: read(certPath), key: read(keyPath), ca: read(bundlePath) };
  return { certPath, keyPath, bundlePath, ...pems };
}

function agentSubject(arg: string): string {
  return arg.replace(/^\/CN=agent\//, '/CN=agent-');
}

function generatePki(agentId: string, cleanups: Cleanups) {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-e2e-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const services = [...WORKLOADS, `agent/${agentId}`].map(manifestEntry);
  const exec = (file: string, args: string[]) =>
    execFileSync(file, args.map(agentSubject), { stdio: 'pipe' });
  ensureDevTls({ manifest: { services }, tlsDir: dir, exec });
  return { leaf: (w: string) => readLeaf(dir, w), signingKeyDir: join(dir, GUARD, SIGNING_DIR) };
}

function tlsOf(leaf: Leaf) {
  return { cert: leaf.cert, key: leaf.key, ca: leaf.ca };
}

function https(port: number): string {
  return `https://${LOOPBACK}:${String(port)}`;
}

function serve(service: string, leaf: Leaf, routes: (router: ConnectRouter) => void) {
  const logger = createLogger('mcp-e2e', 'error');
  return startGrpcServer({ service, port: 0, host: LOOPBACK, logger, tls: tlsOf(leaf), routes });
}

async function startRelay(leaf: World['leaf'], runnerUrl: string): Promise<Relay> {
  const runner = createGrpcClient(Executor, { baseUrl: runnerUrl, tls: tlsOf(leaf(GUARD)) });
  const relay = { seen: [] as ExecuteRequest[], hold: false };
  const server = await serve('executor-relay', leaf('connector-runner'), (router) =>
    router.service(Executor, {
      execute: (req) => {
        relay.seen.push(req);
        return relay.hold ? { result: HELD_RESULT, status: 'ok' } : runner.execute(req);
      },
    }),
  );
  return Object.assign(relay, { server });
}

function baseEnv(leaf: Leaf, prefix: string, p: { health: number; grpc: number }) {
  return {
    PATH: process.env['PATH'] ?? '',
    LOG_LEVEL: 'info',
    PORT: String(p.health),
    GRPC_PORT: String(p.grpc),
    [`${prefix}_TLS_CERT`]: leaf.certPath,
    [`${prefix}_TLS_KEY`]: leaf.keyPath,
    [`${prefix}_TLS_BUNDLE`]: leaf.bundlePath,
  };
}

async function ports(): Promise<{ health: number; grpc: number }> {
  return { health: await freePort(), grpc: await freePort() };
}

async function startProxy(ctx: Ctx, mcp: McpTarget, vault: { url: string; token: string }) {
  const [p, proxyPort] = [await ports(), await freePort()];
  const env = {
    ...baseEnv(ctx.leaf('egress-proxy'), 'EGRESS', p),
    PORT_PROXY: String(proxyPort),
    EGRESS_PRIVATE_HOST_ALLOWLIST: `${LOOPBACK}:${String(mcp.port)}`,
    VAULT_ADDR: vault.url,
    VAULT_TOKEN: vault.token,
  };
  const proc = startProcess('egress-proxy', ctx.binaries.egressProxy, env, ctx.secrets);
  await waitReady(proc, p);
  return { proc, proxyPort, keysUrl: https(p.grpc) };
}

function guardEnv(ctx: Ctx, urls: { deps: string; relay: string; keys: string }) {
  const deps = { PRINCIPALS_URL: urls.deps, USER_DIRECTORY_URL: urls.deps };
  return {
    ...{ ...deps, TOOL_RISK_URL: urls.deps, INTENT_JUDGE_URL: urls.deps },
    ...{ EXECUTOR_URL: urls.relay, EGRESS_KEYS_URL: urls.keys, GATE_MODE: 'off' },
    ...{ DATABASE_URL: ctx.databaseUrl, GUARD_SIGNING_KEY_DIR: ctx.signingKeyDir },
    ...{ OIDC_ISSUER: ISSUER, OIDC_AUDIENCE: 'magnet-mcp-e2e', TEMPORAL_NAMESPACE: 'default' },
    TEMPORAL_ADDRESS: `${LOOPBACK}:${String(ctx.closedPort)}`,
  };
}

async function startGuard(ctx: Ctx, urls: { deps: string; relay: string; keys: string }) {
  const p = await ports();
  const env = { ...baseEnv(ctx.leaf(GUARD), 'GUARD', p), ...guardEnv(ctx, urls) };
  const proc = startProcess('policy-guard', ctx.binaries.policyGuard, env, ctx.secrets);
  await waitReady(proc, p);
  const pushed = (l: { fields?: Record<string, unknown> }) =>
    l.fields?.['message'] === 'execution-token keys pushed' &&
    l.fields['target_name'] === 'egress-proxy';
  await waitUntil(() => proc.logs().some(pushed), KEY_PUSH_MS, 'the Guard pushing its keys');
  return { proc, url: https(p.grpc) };
}

async function startConnectorRunner(ctx: Ctx, proxyPort: number, cleanups: Cleanups) {
  const leaf = ctx.leaf('connector-runner');
  const running = await startRunner(
    configSchema.parse({
      ...{ PORT: '0', GRPC_PORT: '0', LOG_LEVEL: 'error' },
      EGRESS_PROXY_URL: `http://${LOOPBACK}:${String(proxyPort)}`,
      ...{ GRPC_TLS_CERT: leaf.certPath, GRPC_TLS_KEY: leaf.keyPath, GRPC_TLS_CA: leaf.bundlePath },
    }),
  );
  cleanups.push(() => running.close());
  return https(running.grpcPort);
}

async function openPools(databaseUrl: string, cleanups: Cleanups): Promise<Pools> {
  const [pool, registryPool] = [createPool(databaseUrl), createPool(databaseUrl)];
  registryPool.on('connect', (client) => void client.query(`SET ROLE ${REGISTRY_ROLE}`));
  cleanups.push(
    () => pool.end(),
    () => registryPool.end(),
  );
  return { pool, registryPool };
}

async function seedUser(pools: Pools, agentId: string): Promise<string> {
  const subject = `mcp-e2e-${ulid().toLowerCase()}`;
  const found = await pools.registryPool.query<{ id: string }>(
    'SELECT id FROM registry.ensure_user($1, $2, $3, $4)',
    [ulid(), ISSUER, subject, subject.slice(-20)],
  );
  const userId = found.rows[0]?.id;
  if (userId === undefined) throw new Error('ensure_user returned no row');
  await withUserContext(pools.registryPool, userId, (client) =>
    client.query(
      `INSERT INTO registry.agent (id, owner_id, status, active_definition_version)
       VALUES ($1, $2, 'active', $3)`,
      [agentId, userId, DEF_VERSION],
    ),
  );
  await withUserContext(pools.pool, userId, (client) =>
    client.query(
      `INSERT INTO policy."grant" (agent_id, tool_id, mode, user_id, actions)
       VALUES ($1, $2, 'allow', $3, $4::text[])`,
      [agentId, MCP_TOOL_ID, userId, MCP_GRANT_ACTIONS],
    ),
  );
  return userId;
}

function requireDatabaseUrl(): string {
  const url = process.env['DATABASE_URL'];
  if (url === undefined || url === '') {
    throw new Error('the MCP e2e test needs DATABASE_URL (a migrated _test database)');
  }
  return url;
}

function throwaway(): string {
  return randomBytes(SECRET_BYTES).toString('hex');
}

function startDeps(ctx: Ctx, registryPool: pg.Pool, mcp: McpTarget): Promise<GrpcServer> {
  return serve('mcp-e2e-deps', ctx.leaf('agent-registry'), (router) => {
    registerPrincipals(router, registryPool);
    registerUsers(router, registryPool);
    mcp.fakes(router);
  });
}

async function assemble(mcp: McpTarget, cleanups: Cleanups): Promise<World> {
  const databaseUrl = requireDatabaseUrl();
  const binaries = await buildBinaries();
  const agentId = ulid();
  const pools = await openPools(databaseUrl, cleanups);
  const userId = await seedUser(pools, agentId);
  const pki = generatePki(agentId, cleanups);
  const [value, token] = [`Bearer e2e-${throwaway()}`, throwaway()];
  const dbPassword = decodeURIComponent(new URL(databaseUrl).password);
  const secrets = [value, token, dbPassword];
  const ctx = { ...pki, binaries, databaseUrl, secrets, closedPort: await freePort() };
  const vault = await startVault({
    token,
    userId,
    agentId,
    handle: CREDENTIAL_HANDLE,
    host: LOOPBACK,
    secret: value,
  });
  cleanups.push(() => vault.close());
  const deps = await startDeps(ctx, pools.registryPool, mcp);
  cleanups.push(() => deps.close());
  const vaultAt = { url: vault.url, token };
  const services = await startServices(ctx, { mcp, vault: vaultAt, deps }, cleanups);
  return { ...services, leaf: pki.leaf, pool: pools.pool, userId, agentId, secret: value };
}

async function startServices(
  ctx: Ctx,
  parts: { mcp: McpTarget; vault: { url: string; token: string }; deps: GrpcServer },
  cleanups: Cleanups,
) {
  const proxy = await startProxy(ctx, parts.mcp, parts.vault);
  cleanups.push(() => proxy.proc.kill());
  const runnerUrl = await startConnectorRunner(ctx, proxy.proxyPort, cleanups);
  const relay = await startRelay(ctx.leaf, runnerUrl);
  cleanups.push(() => relay.server.close());
  const relayUrl = https(relay.server.port);
  const urls = { deps: https(parts.deps.port), relay: relayUrl, keys: proxy.keysUrl };
  const guard = await startGuard(ctx, urls);
  cleanups.push(() => guard.proc.kill());
  const [privatePort, procs] = [await freePort(), { guard: guard.proc, proxy: proxy.proc }];
  return { ...procs, relay, guardUrl: guard.url, runnerUrl, privatePort };
}

async function unwind(cleanups: Cleanups): Promise<void> {
  const results = await Promise.allSettled(cleanups.reverse().map((undo) => undo()));
  const failed = results.find((r) => r.status === 'rejected');
  if (failed !== undefined) throw (failed as PromiseRejectedResult).reason;
}

const worldCleanups = new WeakMap<World, Cleanups>();

export async function startWorld(mcp: McpTarget): Promise<World> {
  const cleanups: Cleanups = [];
  try {
    const world = await assemble(mcp, cleanups);
    worldCleanups.set(world, cleanups);
    return world;
  } catch (error) {
    await unwind(cleanups).catch(() => undefined);
    throw error;
  }
}

export async function stopWorld(world: World | undefined): Promise<void> {
  if (world === undefined) return;
  await unwind(worldCleanups.get(world) ?? []);
}

export function guardAs(world: World, workload: string) {
  const tls = tlsOf(world.leaf(workload));
  return createGrpcClient(PolicyGuard, { baseUrl: world.guardUrl, tls });
}

export function runnerAs(world: World, workload: string) {
  const tls = tlsOf(world.leaf(workload));
  return createGrpcClient(Executor, { baseUrl: world.runnerUrl, tls });
}
