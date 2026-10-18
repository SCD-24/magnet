/**
 * End-to-end harness for MODEL SELECTION on real Postgres.
 *
 * `startE2E()` boots, all in-process on 127.0.0.1 port 0: a stub Vault (KV v2), a stub model
 * provider (Anthropic / OpenAI / OpenRouter shaped), the REAL agent-registry gRPC handlers on
 * Postgres (role `registry_service`), the REAL model-gateway gRPC handlers (real Vault
 * credential store, real SDK adapters, real provider catalogue, injected recording no-op sleep)
 * and the REAL platform-api routes (Postgres pool inheriting `platform_api_reader` and
 * `platform_api_bootstrap`). Worker-written rows go through agent-worker's real `runAgentStep`
 * on a pool running as `agent_worker_writer`.
 *
 * Needs a migrated Postgres in `DATABASE_URL`. Users are fresh ULID subjects per call to
 * {@link E2E.signIn}, so tests never collide and nothing is truncated.
 */
import { createClient } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import type { AgentUsage } from '@magnet/api-contract';
import { createPool } from '@magnet/db';
import {
  AgentAdmin,
  Agents,
  ModelGateway,
  ProviderConnections,
  UserDirectory,
} from '@magnet/guard-proto';
import type { GenerateRequest as WorkerGenerateRequest } from '../../agent-worker/src/activities/step.js';
import { createActivities } from '../../agent-worker/src/activities/step.js';
import { registerAdmin } from '../../agent-registry/src/admin.js';
import { registerAgents } from '../../agent-registry/src/agents.js';
import { registerUsers } from '../../agent-registry/src/users.js';
import { registerModelGateway } from '../../model-gateway/src/generate.js';
import type { AgentTool, RunAgentStepInput, StepResult } from '@magnet/runtime-contracts';
import { createLogger, startGrpcServer, startHttpServer } from '@magnet/service-kit';
import type { GrpcServer, HttpServer } from '@magnet/service-kit';
import { AuthError } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { gatewayDeps } from './model-e2e-gateway-harness.js';
import type { GatewayOptions } from './model-e2e-gateway-harness.js';
import { createLogCapture, installOutboundGuard } from './model-e2e-guard-harness.js';
import type { LogCapture, OutboundGuard } from './model-e2e-guard-harness.js';
import { startStubProvider, startStubVault } from './model-e2e-stub-harness.js';
import type { StubProvider, StubVault } from './model-e2e-stub-harness.js';
import { createRoutes } from './routes.js';
import type { Verifier } from './routes.js';

export type { OutboundGuard, LogCapture } from './model-e2e-guard-harness.js';
export type {
  CatalogueEntry,
  ProviderName,
  ProviderRequest,
  ScriptStep,
  StubProvider,
  StubVault,
  VaultMode,
} from './model-e2e-stub-harness.js';

const TEST_API_ROLE = 'platform_api_e2e_test';
const CREATE_API_ROLE_SQL = `DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${TEST_API_ROLE}') THEN
    CREATE ROLE ${TEST_API_ROLE} NOLOGIN IN ROLE platform_api_reader, platform_api_bootstrap;
  END IF;
END $$`;

/** Options of {@link startE2E}: default model lists, extra allowlist, catalogue TTL. */
export type E2EOptions = GatewayOptions;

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

/** Result of {@link E2E.runStep}. */
export interface StepRun {
  kind: string;
  /** The step's result (a suspension carries the state to resume with), when it did not fail. */
  result: StepResult | undefined;
  /** The thread/task ids used. */
  taskId: string;
  threadId: string;
  /** The request the worker sent to the gateway (provider/model pin, task class). */
  request: WorkerGenerateRequest | undefined;
  /** Rejection of the step (ConnectError / ApplicationFailure), when it failed. */
  error: unknown;
}

/** The running harness. */
export interface E2E {
  vault: StubVault;
  provider: StubProvider;
  /** Platform-api base URL (`http://127.0.0.1:<port>`). */
  baseUrl: string;
  /** Real agent-registry clients (as platform-api uses them). */
  registry: {
    agents: Client<typeof Agents>;
    admin: Client<typeof AgentAdmin>;
    users: Client<typeof UserDirectory>;
  };
  /** Real model-gateway clients. */
  gateway: { models: Client<typeof ModelGateway>; connections: Client<typeof ProviderConnections> };
  /** Superuser-ish pool (the DATABASE_URL role) for fixtures and assertions. */
  adminPool: pg.Pool;
  /** Pool running as `registry_service`. */
  registryPool: pg.Pool;
  /** Pool running as `agent_worker_writer`. */
  workerPool: pg.Pool;
  /** Pool platform-api uses (inherits platform_api_reader + platform_api_bootstrap). */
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
}

/** Options of {@link E2E.runStep}. */
export interface StepOptions {
  agentId?: string;
  /** `triage` selects the cheap list, anything else the frontier list. */
  modelClass?: string;
  /** Override of the model pin; default is the agent's active definition pin. */
  model?: { provider: string; id: string };
  /** Reuse a task id (duplicate delivery); default a fresh ULID. */
  taskId?: string;
  userText?: string;
  instructions?: string;
  /** Tools offered to the model (default none). */
  tools?: AgentTool[];
  /** Resume a suspended step with this state (pass the same `taskId`). */
  resume?: RunAgentStepInput['resume'];
}

const verifier: Verifier = {
  verify(input) {
    const token = (input ?? '').replace(/^Bearer\s+/i, '');
    if (!token.startsWith('good-')) return Promise.reject(new AuthError('invalid', 'bad'));
    return Promise.resolve({
      issuer: 'https://issuer',
      subject: token.slice('good-'.length),
      preferredUsername: `u${token.slice(-8).toLowerCase()}`,
    });
  },
};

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
  const adminPool = createPool(url);
  await adminPool.query(CREATE_API_ROLE_SQL);
  const registryPool = rolePool(url, 'registry_service');
  const workerPool = rolePool(url, 'agent_worker_writer');
  const apiPool = rolePool(url, TEST_API_ROLE);
  const [vault, provider] = await Promise.all([startStubVault(), startStubProvider()]);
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
  const gwDeps = gatewayDeps(vault, provider, opts, sleeps, logger);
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
      users: createClient(UserDirectory, regT),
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
      verifier,
      userDirectory: clients.registry.users,
      agents: clients.registry.agents,
      agentAdmin: clients.registry.admin,
      models: clients.gateway.models,
      providerConnections: clients.gateway.connections,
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
    adminPool,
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
  });
}

interface Parts {
  vault: StubVault;
  provider: StubProvider;
  sleeps: number[];
  logs: LogCapture;
  guard: OutboundGuard;
  adminPool: pg.Pool;
  registryPool: pg.Pool;
  workerPool: pg.Pool;
  apiPool: pg.Pool;
  registry: E2E['registry'];
  gateway: E2E['gateway'];
  servers: { http: HttpServer; registry: GrpcServer; gateway: GrpcServer };
  baseUrl: string;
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
  const e2e: E2E & { stop(): Promise<void> } = {
    ...p,
    assertNoOutbound: () => {
      if (p.guard.violations.length > 0) throw new Error(p.guard.violations.join('; '));
    },
    reset: () => {
      p.vault.reset();
      p.provider.reset();
      p.sleeps.length = 0;
      p.logs.clear();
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
    stop: async () => {
      const { http, registry, gateway } = p.servers;
      await http.close();
      await gateway.close();
      await registry.close();
      await Promise.all([p.vault.close(), p.provider.close()]);
      await Promise.all([p.adminPool, p.registryPool, p.workerPool, p.apiPool].map((x) => x.end()));
      p.guard.restore();
      e2e.assertNoOutbound();
    },
  };
  return e2e;
}

async function runStep(p: Parts, user: E2EUser, step: StepOptions = {}): Promise<StepRun> {
  const agentId = step.agentId ?? user.agentId;
  if (agentId === null) throw new Error('user has no agent');
  const out: StepRun = {
    kind: '',
    result: undefined,
    taskId: ulid(),
    threadId: ulid(),
    request: undefined,
    error: undefined,
  };
  const acts = createActivities({
    pool: p.workerPool,
    model: {
      generate: (req) => {
        out.request = req;
        return p.gateway.models.generate(req) as never;
      },
    },
  });
  // Like the runtime, take the model pin and class from the agent's active definition.
  const agent = await p.registry.agents.getAgent({ userId: user.userId, agentId });
  const pinned =
    agent.modelProvider !== '' && agent.modelId !== ''
      ? { provider: agent.modelProvider, id: agent.modelId }
      : undefined;
  const model = step.model ?? pinned;
  const input: RunAgentStepInput = {
    taskId: step.taskId ?? out.taskId,
    userId: user.userId,
    agentId,
    threadId: out.threadId,
    userText: step.userText ?? 'hello e2e',
    instructions: step.instructions ?? 'You are helpful.',
    modelClass: step.modelClass ?? (agent.modelClass === '' ? 'coordinator' : agent.modelClass),
    context: { turns: [], memoryItems: [] },
    tools: step.tools ?? [],
    definitionVersion: agent.definitionVersion === '' ? '1' : agent.definitionVersion,
    ...(model === undefined ? {} : { model }),
    ...(step.resume === undefined ? {} : { resume: step.resume }),
  };
  out.taskId = input.taskId;
  try {
    out.result = await acts.runAgentStep(input);
    out.kind = out.result.kind;
  } catch (err) {
    out.error = err;
  }
  return out;
}

/**
 * Stop everything started by {@link startE2E}: servers, pools and the outbound guard. Throws if
 * the guard blocked any non-127.0.0.1 request.
 * @param e2e - the harness returned by startE2E.
 */
export async function stopE2E(e2e: { stop(): Promise<void> }): Promise<void> {
  await e2e.stop();
}
