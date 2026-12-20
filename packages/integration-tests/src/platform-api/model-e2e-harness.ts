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

export type ServiceRole =
  'registry_service' | 'event_ingestion_writer' | 'platform_api_reader' | 'agent_worker_writer';

export type E2EOptions = GatewayOptions & {
  webSearchProvider?: string;
};

export interface E2EUser {
  subject: string;
  authorization: string;
  userId: string;
  agentId: string | null;
  me: Record<string, unknown>;
}

export interface E2E {
  vault: StubVault;
  provider: StubProvider;
  baseUrl: string;
  urls: { registry: string; gateway: string };
  registry: {
    agents: Client<typeof Agents>;
    admin: Client<typeof AgentAdmin>;
    users: Client<typeof UserDirectory>;
  };
  gateway: { models: Client<typeof ModelGateway>; connections: Client<typeof ProviderConnections> };
  asRole<T>(
    role: ServiceRole,
    userId: string,
    fn: (client: pg.PoolClient) => Promise<T>,
  ): Promise<T>;
  registryPool: pg.Pool;
  workerPool: pg.Pool;
  apiPool: pg.Pool;
  sleeps: number[];
  logs: LogCapture;
  guard: OutboundGuard;
  assertNoOutbound(): void;
  reset(): void;
  advanceStoreClock(ms: number): void;
  signIn(subject?: string): Promise<E2EUser>;
  api(user: E2EUser, method: string, path: string, body?: unknown): Promise<Response>;
  connectKey(user: E2EUser, provider: string, apiKey: string): Promise<Response>;
  runStep(user: E2EUser, step?: StepOptions): Promise<StepRun>;
  usage(user: E2EUser, agentId?: string, query?: string): Promise<AgentUsage>;
  budget(user: E2EUser, agentId?: string): Promise<AgentBudget>;
  putBudget(user: E2EUser, body: PutAgentBudget, agentId?: string): Promise<Response>;
}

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

export async function stopE2E(e2e: { stop(): Promise<void> }): Promise<void> {
  await e2e.stop();
}
