import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import type { AgentAdmin, Agents, ModelGateway } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, vi } from 'vitest';
import type { Mock } from 'vitest';
import { createRoutes } from './routes.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

/** Shared test kit for the agent model endpoint tests: stubs, request helpers, server hooks. */
export const USER_A = ulid();
export const AGENT = ulid();
export const setAgentModel: Mock = vi.fn();
/** Mock AgentAdmin.setAgentEffort, wired into the harness server. */
export const setAgentEffort: Mock = vi.fn();
export const getAgent: Mock = vi.fn();
/** Mock AgentAdmin.updateAgentProfile, wired into the harness server. */
export const updateAgentProfile: Mock = vi.fn();
/** Mock AgentAdmin.archiveAgent, wired into the harness server. */
export const archiveAgent: Mock = vi.fn();
/** Mock AgentAdmin.unarchiveAgent, wired into the harness server. */
export const unarchiveAgent: Mock = vi.fn();
const agentAdmin = {
  setAgentModel,
  setAgentEffort,
  updateAgentProfile,
  archiveAgent,
  unarchiveAgent,
} as unknown as Client<typeof AgentAdmin>;
export const listAgents: Mock = vi.fn();
const agents = { getAgent, listAgents } as unknown as Client<typeof Agents>;
/** Mock ModelGateway.listModels, wired into the harness server. */
export const listModels: Mock = vi.fn();
/** Mock ModelGateway.resolveModel, wired into the harness server. */
export const resolveModel: Mock = vi.fn();
const models = { listModels, resolveModel } as unknown as Client<typeof ModelGateway>;
export const good = { provider: 'anthropic', model: 'claude-x', expected_version: 2 };
export const registryAgent = {
  id: AGENT,
  handle: 'h',
  status: 'active',
  name: 'Triage Bot',
  description: 'Sorts the inbox',
  instructions: 'Be brief.',
  modelClass: 'triage',
  definitionVersion: '3',
  modelProvider: 'anthropic',
  modelId: 'claude-x',
};
export const agentJson = {
  id: AGENT,
  handle: 'h',
  status: 'active',
  title: 'Triage Bot',
  description: 'Sorts the inbox',
  instructions: 'Be brief.',
  modelClass: 'triage',
  version: 3,
  model_provider: 'anthropic',
  model_id: 'claude-x',
};
const LONG_MODEL_LENGTH = 256;
const option = (provider: string, model: string): Record<string, unknown> => ({
  provider,
  model,
  displayName: model,
  defaultFor: [],
  contextLength: 0,
});
/** Default gateway catalogue: contains the `good` model and a few others. */
export const CATALOGUE = [
  option('anthropic', 'claude-x'),
  option('openai', 'gpt-4o'),
  option('openrouter', 'meta-llama/llama-3.1-70b-instruct'),
  option('anthropic', 'm'.repeat(LONG_MODEL_LENGTH)),
];
export const INCOMPLETE = {
  code: 'model_incomplete',
  message: 'model_provider and model_id go together',
};
export const UNAVAILABLE = { code: 'registry_unavailable', message: 'registry unavailable' };
let server: HttpServer;
const env = { base: '' };

/** Starts a platform-api test server, with or without the AgentAdmin client. */
export function start(withAdmin: boolean): Promise<HttpServer> {
  return startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'silent'),
    handler: createRoutes({
      verifier: stubVerifier,
      userDirectory: stubDirectory({ a: USER_A }, USER_A),
      agents,
      pool: {} as pg.Pool,
      webOrigin: 'https://app.example',
      agentAdmin: withAdmin ? agentAdmin : undefined,
      models,
    }),
  });
}

/** PUTs a raw body to the model endpoint. */
export const put = (
  raw: string,
  id = AGENT,
  auth = 'Bearer good-a',
  origin = env.base,
): Promise<Response> =>
  fetch(`${origin}/v1/agents/${id}/model`, {
    method: 'PUT',
    headers: { authorization: auth, 'content-type': 'application/json' },
    body: raw,
  });
/** PUTs a JSON body to the model endpoint. */
export const putJson = (b: unknown, id = AGENT): Promise<Response> => put(JSON.stringify(b), id);
/** A rejected promise carrying a ConnectError. */
export const reject = (code: Code, msg = 'x'): Promise<never> =>
  Promise.reject(new ConnectError(msg, code));
/** Reads a response as [status, json]. */
export const result = async (res: Response): Promise<[number, unknown]> => [
  res.status,
  await res.json(),
];

/** Registers the server and mock-reset hooks for the calling test file. */
export function installHarness(): void {
  beforeAll(async () => {
    server = await start(true);
    env.base = `http://127.0.0.1:${server.port}`;
  });
  afterAll(() => server.close());
  beforeEach(() => {
    setAgentModel.mockReset();
    setAgentEffort.mockReset();
    updateAgentProfile.mockReset();
    archiveAgent.mockReset();
    unarchiveAgent.mockReset();
    getAgent.mockReset();
    listModels.mockReset();
    resolveModel.mockReset();
    listAgents.mockReset();
    listModels.mockResolvedValue({ models: CATALOGUE, degraded: false });
    getAgent.mockResolvedValue(registryAgent);
  });
}

/** Base URL of the shared test server (valid after beforeAll). */
export const baseUrl = (): string => env.base;
