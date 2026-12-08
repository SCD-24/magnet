/**
 * Harness of the MCP call and introspection end-to-end test. Real policy-guard and egress-proxy
 * binaries, the real connector-runner Executor in this process, real mutual TLS with test-generated
 * certificates and the migrated `_test` database. Beside them, in this process: the real
 * agent-registry Principals and UserDirectory handlers, the test's ToolRisk and IntentJudge fakes,
 * and a Vault KV v2 endpoint holding one throwaway credential. A recording Executor relay stands
 * between the Guard and the runner: it forwards each request unchanged and keeps it, so a test sees
 * exactly what the runner received, or holds it unsent. The MCP server is the test's own; it is the
 * only private `host:port` the proxy allows. Temporal points at a closed port: nothing here signals.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConnectRouter } from '@connectrpc/connect';
import { createPool, withUserContext } from '@magnet/db';
import { Executor, PolicyGuard } from '@magnet/guard-proto';
import type { ExecuteRequest } from '@magnet/guard-proto';
import { createGrpcClient, createLogger, startGrpcServer } from '@magnet/service-kit';
import type { GrpcServer } from '@magnet/service-kit';
import { listenEphemeral } from '@magnet/service-kit/testing';
import type { EphemeralServer } from '@magnet/service-kit/testing';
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

const LOOPBACK = '127.0.0.1';
const ISSUER = 'https://idp.mcp-e2e.test';
const REGISTRY_ROLE = 'registry_service';
const GUARD = 'policy-guard';
const SIGNING_DIR = 'guard-keys';
const KEY_PUSH_MS = 30_000;
const SECRET_BYTES = 24;
const HELD_RESULT = new TextEncoder().encode('{"tools":[]}');
/** Every workload the test speaks or serves as, each with its real SPIFFE id. */
const SERVERS = [GUARD, 'egress-proxy', 'connector-runner', 'agent-registry'];
const WORKLOADS = [...SERVERS, 'tool-mcp-registry', 'platform-api'];

/** Tool id of the registered MCP server; its tools are `<id>@1:<name>`. */
export const MCP_TOOL_ID = 'mcp_e2e';
/** Actions the seeded grant covers: a grant without an action list covers none (#830). */
export const MCP_GRANT_ACTIONS = ['echo', 'write'];
/** Handle of the user's MCP credential: never a secret. */
export const CREDENTIAL_HANDLE = 'user.mcp-e2e';
/** Definition version of the seeded agent and of every task. */
export const DEF_VERSION = 1;

/** The test's MCP server and the registry fakes bound to it. */
export interface McpTarget {
  port: number;
  /** The tool's registered destination on that port. */
  endpoint: string;
  /** Registers the Guard's ToolRisk and IntentJudge fakes. */
  fakes: (router: ConnectRouter) => void;
}

/** The recording relay between the Guard and the runner. */
export interface Relay {
  server: GrpcServer;
  seen: ExecuteRequest[];
  /** True: keep requests unsent and answer each with an empty `tools/list` page. */
  hold: boolean;
}

/** Everything the test talks to. */
export interface World {
  leaf: (workload: string) => Leaf;
  pool: pg.Pool;
  userId: string;
  agentId: string;
  /** The throwaway credential value the proxy injects; never printed. */
  secret: string;
  relay: Relay;
  guard: ServiceProcess;
  proxy: ServiceProcess;
  guardUrl: string;
  runnerUrl: string;
  /** A loopback port that is not on the proxy's private allowlist. */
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

/** The generator names the subject after the service; a `/` there would start a second RDN. */
function agentSubject(arg: string): string {
  return arg.replace(/^\/CN=agent\//, '/CN=agent-');
}

/** Certificates of every workload plus the agent's own SVID `agent/<agentId>`. */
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

/**
 * Vault KV v2 holding the user's one credential and the host index that routes it: the proxy
 * checks that the token's agent is on the route of the handle for the destination host before it
 * reads the credential (`credential_not_owned` / `credential_not_attached` otherwise), so the
 * route lists the seeded agent. Anything else is a 404.
 */
function startVault(
  token: string,
  user: { userId: string; agentId: string },
  secret: string,
): Promise<EphemeralServer> {
  const base = `/v1/secret/data/users/${user.userId}`;
  const route = {
    handle: CREDENTIAL_HANDLE,
    prefixes: [],
    agents: [user.agentId],
    unscoped_default: false,
    respect_existing_auth: false,
  };
  const docs = new Map<string, unknown>([
    [`${base}/creds/${CREDENTIAL_HANDLE}`, { header: 'Authorization', value: secret }],
    [`${base}/hosts/${LOOPBACK}`, { routes: [route] }],
  ]);
  const http = createServer((req, res) => {
    const doc = req.headers['x-vault-token'] === token ? docs.get(req.url ?? '') : undefined;
    res.statusCode = doc === undefined ? 404 : 200;
    res.setHeader('content-type', 'application/json');
    res.end(doc === undefined ? '{}' : JSON.stringify({ data: { data: doc } }));
  });
  return listenEphemeral(http);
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

/** A real policy-guard, ready once it has pushed its token keys to the proxy. */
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

/**
 * A fresh user with one active agent granted the MCP server's tools. The grant is written as the
 * DATABASE_URL login, as the Guard's own tests seed it: the registry role may only grant a tool
 * with a catalogue row, and this test has no tool registry.
 */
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
  const vault = await startVault(token, { userId, agentId }, value);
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

/**
 * Start the world around the test's MCP server.
 * @param mcp - where the MCP server listens, and the registry fakes bound to it.
 * @returns the world; pair with {@link stopWorld}.
 * @throws Error when cargo, openssl or the database is missing.
 */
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

/** Stop every process and server and undo the world (undefined when {@link startWorld} failed). */
export async function stopWorld(world: World | undefined): Promise<void> {
  if (world === undefined) return;
  await unwind(worldCleanups.get(world) ?? []);
}

/** A PolicyGuard client speaking over mTLS as `workload`: a generated one or `agent/<agentId>`. */
export function guardAs(world: World, workload: string) {
  const tls = tlsOf(world.leaf(workload));
  return createGrpcClient(PolicyGuard, { baseUrl: world.guardUrl, tls });
}

/** A client of the runner's Executor speaking over mTLS as `workload`, bypassing the relay. */
export function runnerAs(world: World, workload: string) {
  const tls = tlsOf(world.leaf(workload));
  return createGrpcClient(Executor, { baseUrl: world.runnerUrl, tls });
}
