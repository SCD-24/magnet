/**
 * End-to-end harness for MODEL SELECTION on real Postgres.
 *
 * `startE2E()` boots, all in-process on 127.0.0.1 port 0: a stub Vault (KV v2), a stub model
 * provider (Anthropic / OpenAI / OpenRouter shaped), the REAL agent-registry gRPC handlers on
 * Postgres (role `registry_service`), the REAL model-gateway gRPC handlers (real Vault
 * credential store, real SDK adapters, real provider catalogue, injected recording no-op sleep)
 * and the REAL platform-api routes (Postgres pool holding every role `magnet_platform_api`
 * holds, via platform-api-roles.ts). Worker-written rows go through agent-worker's real `runAgentStep`
 * on a pool running as `agent_worker_writer`.
 *
 * Needs a migrated Postgres in `DATABASE_URL`. Users are fresh ULID subjects per call to
 * {@link E2E.signIn}, so tests never collide and nothing is truncated.
 */
import { createClient } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import type { AgentBudget, AgentUsage, PutAgentBudget } from '@magnet/api-contract';
import { createPool, withUserContext } from '@magnet/db';
import {
  AgentAdmin,
  Agents,
  ModelGateway,
  ProviderConnections,
  UserDirectory,
} from '@magnet/guard-proto';
import { vi } from 'vitest';
import { registerAdmin } from '../../../../services/agent-registry/src/admin.js';
import { registerAgents } from '../../../../services/agent-registry/src/agents.js';
import { registerUsers } from '../../../../services/agent-registry/src/users.js';
import { registerModelGateway } from '../../../../services/model-gateway/src/generate.js';
import { CACHE_TTL_MS } from '../../../../services/model-gateway/src/vault.js';
import { createLogger, startGrpcServer, startHttpServer } from '@magnet/service-kit';
import type { GrpcServer, HttpServer } from '@magnet/service-kit';
import { AuthError } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { gatewayDeps } from './model-e2e-gateway-harness.js';
import type { GatewayOptions } from './model-e2e-gateway-harness.js';
import { createLogCapture, installOutboundGuard } from './model-e2e-guard-harness.js';
import type { LogCapture, OutboundGuard } from './model-e2e-guard-harness.js';
import { ensureApiTestRole } from './platform-api-roles.js';
import { runStep } from './model-e2e-step-harness.js';
import type { StepOptions, StepRun } from './model-e2e-step-harness.js';
import { startStubProvider, startStubVault } from './model-e2e-stub-harness.js';
import type { StubProvider, StubVault } from './model-e2e-stub-harness.js';
import { createRoutes } from '../../../../services/platform-api/src/routes.js';
import type { Verifier } from '../../../../services/platform-api/src/routes.js';

export type { StepRun } from './model-e2e-step-harness.js';

/** Service roles fixtures may assume (all grantable to the DATABASE_URL login). */
export type ServiceRole =
  'registry_service' | 'event_ingestion_writer' | 'platform_api_reader' | 'agent_worker_writer';

/** Options of {@link startE2E}: default model lists, extra allowlist, catalogue TTL, search provider. */
export type E2EOptions = GatewayOptions & {
  /** WEB_SEARCH_PROVIDER of platform-api; unset means web search is not available. */
  webSearchProvider?: string;
};

/** A signed-in user. */
export interface E2EUser {
  /** The OIDC-like subject; also the bearer token is `good-<subject>`. */
  subject: string;
  /** `Bearer good-<subject>`. */
  authorization: string;
  userId: string;
  /** Id of the first Assistant agent created by the bootstrap, when it ran. */
  agentId: string | null;
  /** Raw `/v1/me` body. */
  me: Record<string, unknown>;
}

/** The running harness. */
export interface E2E {
  vault: StubVault;
  provider: StubProvider;
  /** Platform-api base URL (`http://127.0.0.1:<port>`). */
  baseUrl: string;
  /** Base URLs (`http://127.0.0.1:<port>`) of the in-process gRPC registry and model-gateway. */
  urls: { registry: string; gateway: string };
  /** Real agent-registry clients (as platform-api uses them). */
  registry: {
    agents: Client<typeof Agents>;
    admin: Client<typeof AgentAdmin>;
    users: Client<typeof UserDirectory>;
  };
  /** Real model-gateway clients. */
  gateway: { models: Client<typeof ModelGateway>; connections: Client<typeof ProviderConnections> };
  /**
   * Run fixtures and assertions as a service role under one tenant: a transaction with
   * `SET LOCAL ROLE <role>` and `app.user_id` set, so RLS applies exactly as in production.
   * The DATABASE_URL login itself is never used to touch tenant tables.
   */
  asRole<T>(
    role: ServiceRole,
    userId: string,
    fn: (client: pg.PoolClient) => Promise<T>,
  ): Promise<T>;
  /** Pool running as `registry_service`. */
  registryPool: pg.Pool;
  /** Pool running as `agent_worker_writer`. */
  workerPool: pg.Pool;
  /** Pool platform-api uses (holds every role magnet_platform_api holds, via platform-api-roles.ts). */
  apiPool: pg.Pool;
  /** Backoff delays (ms) the gateway asked its injected sleep for, in order. */
  sleeps: number[];
  /** Captured gateway + platform-api + registry log output. */
  logs: LogCapture;
  guard: OutboundGuard;
  /** Throw when the outbound guard blocked a request. */
  assertNoOutbound(): void;
  /** Reset stub vault/provider state, recorded sleeps and logs (users and secrets are kept). */
  reset(): void;
  /**
   * Move the credential store's cache clock forward by `ms` (API-key credentials and misses);
   * the catalogue cache, budgets, usage and subscription expiry (connected.ts) keep the real
   * clock. Never moves back and is not reset by {@link reset}: entries carry the moved clock.
   * @throws Error when ms is negative or the total would reach CACHE_TTL_MS.
   */
  advanceStoreClock(ms: number): void;
  /** Sign a fresh ULID user in through the real `/v1/me` path (creates user + first agent). */
  signIn(subject?: string): Promise<E2EUser>;
  /** Call a platform-api route as a user. */
  api(user: E2EUser, method: string, path: string, body?: unknown): Promise<Response>;
  /** Connect an API key through platform-api's `PUT /v1/model-providers/<p>/api-key`. */
  connectKey(user: E2EUser, provider: string, apiKey: string): Promise<Response>;
  /**
   * Drive one agent step like agent-worker does (real `runAgentStep`, which calls the gateway
   * and writes step.model_call / agent.reply / history rows as `agent_worker_writer`).
   */
  runStep(user: E2EUser, step?: StepOptions): Promise<StepRun>;
  /** `GET /v1/agents/<id>/usage` parsed (default agent = the user's first agent). */
  usage(user: E2EUser, agentId?: string, query?: string): Promise<AgentUsage>;
  /** `GET /v1/agents/<id>/budget` parsed (default agent = the user's first agent). */
  budget(user: E2EUser, agentId?: string): Promise<AgentBudget>;
  /** `PUT /v1/agents/<id>/budget` (default agent = the user's first agent); the raw response. */
  putBudget(user: E2EUser, body: PutAgentBudget, agentId?: string): Promise<Response>;
}

/** Verifier accepting `Bearer good-<subject>` with a username unique per subject. */
export const e2eVerifier: Verifier = {
  verify(input) {
    const token = (input ?? '').replace(/^Bearer\s+/i, '');
    if (!token.startsWith('good-')) return Promise.reject(new AuthError('invalid', 'bad'));
    return Promise.resolve({
      issuer: 'https://issuer',
      subject: token.slice('good-'.length),
      preferredUsername: `u${token.slice(-8).toLowerCase()}`,
      emailVerified: false,
    });
  },
};

/** The registry user directory with every ensured user reported as approved (the account gate is not under test here). */
function approvedUsers(users: Client<typeof UserDirectory>): Client<typeof UserDirectory> {
  return {
    ...users,
    ensureUser: async (req: Parameters<typeof users.ensureUser>[0]) => ({
      ...(await users.ensureUser(req)),
      status: 'approved',
    }),
    resolveUser: async (req: Parameters<typeof users.resolveUser>[0]) => ({
      ...(await users.resolveUser(req)),
      status: 'approved',
    }),
  } as unknown as Client<typeof UserDirectory>;
}

function rolePool(url: string, role: string): pg.Pool {
  const pool = createPool(url);
  pool.on('connect', (c) => void c.query(`SET ROLE ${role}`));
  return pool;
}

/**
 * Boot the whole stack. Pair with {@link stopE2E} (or `await e2e.stop()` through it).
 * @param opts - model default lists, allowlist and catalogue TTL.
 * @returns the running harness.
 * @throws Error when DATABASE_URL is unset.
 */
export async function startE2E(opts: E2EOptions = {}): Promise<E2E & { stop(): Promise<void> }> {
  const url = process.env.DATABASE_URL;
  if (url === undefined || url === '') throw new Error('DATABASE_URL is required');
  const guard = installOutboundGuard();
  const logs = createLogCapture();
  const logger = createLogger('model-e2e', 'debug', logs.destination);
  const sleeps: number[] = [];
  const loginPool = createPool(url);
  const apiRole = await ensureApiTestRole(url);
  const registryPool = rolePool(url, 'registry_service');
  const workerPool = rolePool(url, 'agent_worker_writer');
  const apiPool = rolePool(url, apiRole);
  const [vault, provider] = await Promise.all([startStubVault(), startStubProvider()]);
  // Plaintext gRPC servers without peer identity: dev-only opt-in until stop().
  vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '1');
  const registry = await startGrpcServer({
    service: 'agent-registry-e2e',
    port: 0,
    host: '127.0.0.1',
    logger,
    routes: (r) => {
      registerUsers(r, registryPool);
      registerAgents(r, registryPool);
      registerAdmin(r, registryPool);
    },
  });
  const storeClock = { offset: 0 };
  const gwDeps = gatewayDeps(
    vault,
    provider,
    opts,
    sleeps,
    logger,
    () => Date.now() + storeClock.offset,
  );
  const gateway = await startGrpcServer({
    service: 'model-gateway-e2e',
    port: 0,
    host: '127.0.0.1',
    logger,
    routes: (r) => registerModelGateway(r, gwDeps),
  });
  const regT = createGrpcTransport({ baseUrl: `http://127.0.0.1:${String(registry.port)}` });
  const gwT = createGrpcTransport({ baseUrl: `http://127.0.0.1:${String(gateway.port)}` });
  const clients = {
    registry: {
      agents: createClient(Agents, regT),
      admin: createClient(AgentAdmin, regT),
      users: approvedUsers(createClient(UserDirectory, regT)),
    },
    gateway: {
      models: createClient(ModelGateway, gwT),
      connections: createClient(ProviderConnections, gwT),
    },
  };
  const http = await startHttpServer({
    service: 'platform-api-e2e',
    port: 0,
    host: '127.0.0.1',
    logger,
    handler: createRoutes({
      verifier: e2eVerifier,
      userDirectory: clients.registry.users,
      agents: clients.registry.agents,
      agentAdmin: clients.registry.admin,
      models: clients.gateway.models,
      providerConnections: clients.gateway.connections,
      ...(opts.webSearchProvider === undefined
        ? {}
        : { webSearchProvider: opts.webSearchProvider }),
      pool: apiPool,
      webOrigin: 'https://app.example',
    }),
  });
  const base = {
    vault,
    provider,
    sleeps,
    logs,
    guard,
    storeClock,
    loginPool,
    registryPool,
    workerPool,
    apiPool,
  };
  const servers = { http, registry, gateway };
  return buildE2E({
    ...base,
    ...clients,
    servers,
    baseUrl: `http://127.0.0.1:${String(http.port)}`,
    urls: {
      registry: `http://127.0.0.1:${String(registry.port)}`,
      gateway: `http://127.0.0.1:${String(gateway.port)}`,
    },
  });
}

interface Parts {
  vault: StubVault;
  provider: StubProvider;
  sleeps: number[];
  logs: LogCapture;
  guard: OutboundGuard;
  storeClock: { offset: number };
  loginPool: pg.Pool;
  registryPool: pg.Pool;
  workerPool: pg.Pool;
  apiPool: pg.Pool;
  registry: E2E['registry'];
  gateway: E2E['gateway'];
  servers: { http: HttpServer; registry: GrpcServer; gateway: GrpcServer };
  baseUrl: string;
  urls: E2E['urls'];
}

function buildE2E(p: Parts): E2E & { stop(): Promise<void> } {
  const api: E2E['api'] = (user, method, path, body) =>
    fetch(`${p.baseUrl}${path}`, {
      method,
      headers: {
        authorization: user.authorization,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const { loginPool, storeClock, ...exposed } = p;
  const e2e: E2E & { stop(): Promise<void> } = {
    ...exposed,
    asRole: (role, userId, fn) =>
      withUserContext(loginPool, userId, async (client) => {
        await client.query(`SET LOCAL ROLE ${role}`);
        return fn(client);
      }),
    assertNoOutbound: () => {
      if (p.guard.violations.length > 0) throw new Error(p.guard.violations.join('; '));
    },
    reset: () => {
      p.vault.reset();
      p.provider.reset();
      p.sleeps.length = 0;
      p.logs.clear();
    },
    advanceStoreClock: (ms) => {
      // Past CACHE_TTL_MS every cached credential of the file would expire under later tests.
      if (ms < 0 || storeClock.offset + ms >= CACHE_TTL_MS)
        throw new Error(`bad store clock move ${String(ms)}`);
      storeClock.offset += ms;
    },
    api,
    signIn: async (subject = ulid()) => {
      const authorization = `Bearer good-${subject}`;
      const user: E2EUser = { subject, authorization, userId: '', agentId: null, me: {} };
      const res = await api(user, 'GET', '/v1/me');
      if (res.status !== 200) throw new Error(`/v1/me answered ${String(res.status)}`);
      const me = (await res.json()) as Record<string, unknown>;
      const agentId = (me.defaultAgentId as string | null | undefined) ?? null;
      return { ...user, userId: String(me.userId), agentId, me };
    },
    connectKey: (user, provider, apiKey) =>
      api(user, 'PUT', `/v1/model-providers/${provider}/api-key`, { apiKey }),
    runStep: (user, step) => runStep(p, user, step),
    usage: async (user, agentId, query = '') => {
      const id = agentId ?? user.agentId;
      if (id === null) throw new Error('user has no agent');
      const res = await api(
        user,
        'GET',
        `/v1/agents/${id}/usage${query === '' ? '' : `?${query}`}`,
      );
      if (res.status !== 200) throw new Error(`usage answered ${String(res.status)}`);
      return (await res.json()) as AgentUsage;
    },
    budget: async (user, agentId) => {
      const id = agentId ?? user.agentId;
      if (id === null) throw new Error('user has no agent');
      const res = await api(user, 'GET', `/v1/agents/${id}/budget`);
      if (res.status !== 200) throw new Error(`budget answered ${String(res.status)}`);
      return (await res.json()) as AgentBudget;
    },
    putBudget: (user, body, agentId) => {
      const id = agentId ?? user.agentId;
      if (id === null) throw new Error('user has no agent');
      return api(user, 'PUT', `/v1/agents/${id}/budget`, body);
    },
    stop: async () => {
      const { http, registry, gateway } = p.servers;
      await http.close();
      await gateway.close();
      await registry.close();
      await Promise.all([p.vault.close(), p.provider.close()]);
      await Promise.all([loginPool, p.registryPool, p.workerPool, p.apiPool].map((x) => x.end()));
      p.guard.restore();
      vi.unstubAllEnvs();
      e2e.assertNoOutbound();
    },
  };
  return e2e;
}

/**
 * Stop everything started by {@link startE2E}: servers, pools and the outbound guard. Throws if
 * the guard blocked any non-127.0.0.1 request.
 * @param e2e - the harness returned by startE2E.
 */
export async function stopE2E(e2e: { stop(): Promise<void> }): Promise<void> {
  await e2e.stop();
}
