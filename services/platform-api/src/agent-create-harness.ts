import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { countAgentToolActions, DEFAULT_AGENT_TOOLS } from '@magnet/api-contract';
import type { AgentToolGrant } from '@magnet/api-contract';
import { TaskClass } from '@magnet/guard-proto';
import type { AgentAdmin, Agents, ModelGateway } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, expect, vi } from 'vitest';
import type { Mock } from 'vitest';
import type { RoutesDeps } from './routes-deps.js';
import { createRoutes } from './routes.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

export const USER = ulid();
export const AGENT = ulid();
export const createAgent: Mock = vi.fn();
export const resolveHandle: Mock = vi.fn();
export const getDefinition: Mock = vi.fn();
export const getAgent: Mock = vi.fn();
export const listModels: Mock = vi.fn();
export const admin = { createAgent, resolveHandle, getDefinition } as unknown as Client<
  typeof AgentAdmin
>;
export const agents = { getAgent, listAgents: vi.fn() } as unknown as Client<typeof Agents>;
export const models = { listModels } as unknown as Client<typeof ModelGateway>;

export const option = (provider: string, model: string, defaultFor: TaskClass[] = []): object => ({
  provider,
  model,
  displayName: model,
  defaultFor,
  contextLength: 0,
});
export const CATALOGUE = [
  option('openai', 'gpt-4o'),
  option('anthropic', 'claude-sonnet-4-5', [TaskClass.COORDINATOR]),
];
export const registryAgent = {
  id: AGENT,
  handle: '@alice-dev',
  status: 'active',
  name: 'Alice',
  description: 'Software developer.',
  instructions: 'You are a software developer.',
  modelClass: 'coordinator',
  definitionVersion: '1',
  modelProvider: 'anthropic',
  modelId: 'claude-sonnet-4-5',
};
export const agentJson = {
  id: AGENT,
  handle: '@alice-dev',
  status: 'active',
  title: 'Alice',
  description: 'Software developer.',
  instructions: 'You are a software developer.',
  modelClass: 'coordinator',
  version: 1,
  model_provider: 'anthropic',
  model_id: 'claude-sonnet-4-5',
};
export const body = { handle: 'alice-dev', title: 'Alice', role: 'dev' };
export const DEFAULT_MODEL = { provider: 'anthropic', id: 'claude-sonnet-4-5' };
export const defaultSpec = {
  name: 'Alice',
  description: 'Software developer.',
  instructions: expect.stringContaining('software developer') as unknown,
  model: { provider: 'anthropic', id: 'claude-sonnet-4-5' },
  tools: DEFAULT_AGENT_TOOLS,
};
export const specBytes = (spec: unknown): Uint8Array =>
  new TextEncoder().encode(JSON.stringify(spec));

/** A pool whose every query returns no rows: no stored tool preferences, so today's defaults. */
export const emptyPool = {
  connect: () => Promise.resolve({ query: () => Promise.resolve({ rows: [] }), release: vi.fn() }),
} as unknown as pg.Pool;

/**
 * Pads DEFAULT_AGENT_TOOLS so a new agent without preferences starts with `total` tool actions.
 * @param total - the action total to reach.
 * @returns the undo, which the caller must run.
 */
export function padDefaultTools(total: number): () => void {
  const defaults = DEFAULT_AGENT_TOOLS as AgentToolGrant[];
  const length = total - countAgentToolActions(defaults);
  const actions = Array.from({ length }, (_, i) => `a${i}`);
  defaults.push({ tool_id: 'bulk', version: 1, actions });
  return () => void defaults.pop();
}

let server: HttpServer;
let base = '';

/**
 * Starts a platform-api test server, with or without the AgentAdmin and model clients.
 * @param withAdmin - whether the AgentAdmin client is configured.
 * @param withModels - whether the model gateway client is configured.
 * @param extra - route dependencies that replace the defaults (pool, tool registry, flag, logger).
 */
export function start(
  withAdmin: boolean,
  withModels = true,
  extra: Partial<RoutesDeps> = {},
): Promise<HttpServer> {
  return startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'silent'),
    handler: createRoutes({
      verifier: stubVerifier,
      userDirectory: stubDirectory({ a: USER }, USER),
      agents,
      pool: emptyPool,
      webOrigin: 'https://app.example',
      agentAdmin: withAdmin ? admin : undefined,
      models: withModels ? models : undefined,
      ...extra,
    }),
  });
}

export const post = (
  raw: unknown,
  headers: Record<string, string> = {},
  origin = base,
): Promise<Response> =>
  fetch(`${origin}/v1/agents`, {
    method: 'POST',
    headers: { authorization: 'Bearer good-a', 'content-type': 'application/json', ...headers },
    body: typeof raw === 'string' ? raw : JSON.stringify(raw),
  });
export const reject = (code: Code): Promise<never> => Promise.reject(new ConnectError('x', code));
export const sentSpec = (): unknown =>
  JSON.parse(
    new TextDecoder().decode((createAgent.mock.calls[0]?.[0] as { specJson: Uint8Array }).specJson),
  );

/** Base URL of the shared test server. */
export const baseUrl = (): string => base;

/**
 * Registers the server and mock-reset hooks for the calling test file.
 * @param extra - route dependencies that replace the defaults of the shared server.
 */
export function installHarness(extra: Partial<RoutesDeps> = {}): void {
  beforeAll(async () => {
    server = await start(true, true, extra);
    base = `http://127.0.0.1:${server.port}`;
  });
  afterAll(() => server.close());
  beforeEach(() => {
    for (const m of [createAgent, resolveHandle, getDefinition, getAgent, listModels])
      m.mockReset();
    listModels.mockResolvedValue({ models: CATALOGUE, degraded: false });
    createAgent.mockResolvedValue({ id: AGENT, handle: '@alice-dev' });
    getAgent.mockResolvedValue(registryAgent);
  });
}
