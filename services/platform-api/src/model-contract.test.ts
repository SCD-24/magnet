import { readFileSync } from 'node:fs';
import { Code } from '@connectrpc/connect';
import { Agent } from '@magnet/api-contract';
import type { SetAgentModelRequest } from '@magnet/api-contract';
import {
  MODEL_SELECTION_FIXTURES,
  listModelSelectionFixtureFiles,
  loadModelSelectionFixture,
  type ModelSelectionFixtureName,
} from '@magnet/api-contract/fixtures';
import { TaskClass } from '@magnet/guard-proto';
import { describe, expect, it } from 'vitest';
import {
  AGENT,
  USER_A,
  baseUrl,
  getAgent,
  installHarness,
  listModels,
  putJson,
  reject,
  setAgentModel,
} from './agent-model-harness.js';

/** Contract test: every model-selection fixture against the live GET /v1/models and PUT model routes. */
installHarness();

type RequestName = 'set-model.request.json' | 'unpin.request.json';
/** Contract-only fixtures: the wire shape is fixed but the routes do not produce/consume it yet. */
type ContractOnlyName =
  'set-model.request-acknowledged.json' | 'set-model.400-model-not-available.json';
type AgentName = 'set-model.200.json' | 'unpin.200.json' | 'set-model.200-noop.json';
type ResponseName = {
  [K in ModelSelectionFixtureName]: (typeof MODEL_SELECTION_FIXTURES)[K]['status'] extends null
    ? never
    : K;
}[Exclude<ModelSelectionFixtureName, ContractOnlyName>];
type Driver = () => Promise<Response>;

const REQUEST_NAMES: RequestName[] = ['set-model.request.json', 'unpin.request.json'];
const CONTRACT_ONLY: ContractOnlyName[] = [
  'set-model.request-acknowledged.json',
  'set-model.400-model-not-available.json',
];
const FIXTURE_URL = new URL(
  '../../../packages/api-contract/fixtures/model-selection/',
  import.meta.url,
);
const AUTH = { authorization: 'Bearer good-a' };

/** Reads a fixture file as raw JSON, bypassing schema parsing (so stripped keys stay visible). */
function rawFixture(name: ModelSelectionFixtureName): unknown {
  return JSON.parse(readFileSync(new URL(name, FIXTURE_URL), 'utf8'));
}

/** Registry-shaped agent that serializes to the fixture's agent. */
function registryFrom(name: AgentName | 'set-model.409.json'): Record<string, string> {
  const loaded = loadModelSelectionFixture(name);
  const a = 'agent' in loaded ? loaded.agent : loaded;
  return {
    id: a.id,
    handle: a.handle,
    status: a.status,
    name: a.title,
    description: a.description,
    instructions: a.instructions,
    modelClass: a.modelClass,
    definitionVersion: a.version === null ? '' : String(a.version),
    modelProvider: a.model_provider ?? '',
    modelId: a.model_id ?? '',
  };
}

/** Arms a successful save that reads back the fixture's agent. */
function saved(changed: boolean, agent: AgentName): void {
  setAgentModel.mockResolvedValue({ changed });
  getAgent.mockResolvedValue(registryFrom(agent));
}

/** Arms a registry failure on save; a stale-save read-back returns the 409 fixture's agent. */
function registryError(code: Code, message: string): void {
  setAgentModel.mockImplementationOnce(() => reject(code, message));
  getAgent.mockResolvedValue(registryFrom('set-model.409.json'));
}

const setReq = (): SetAgentModelRequest => loadModelSelectionFixture('set-model.request.json');

/** GETs the catalogue with the gateway answering `models`. */
function getModels(models: unknown): Promise<Response> {
  listModels.mockResolvedValueOnce({ models });
  return fetch(`${baseUrl()}/v1/models`, { headers: AUTH });
}

/** Gateway catalogue entries for the list-models.ok.json fixture. */
function okCatalogue(): unknown[] {
  return loadModelSelectionFixture('list-models.ok.json').models.map((m) => ({
    provider: m.provider,
    model: m.model,
    displayName: m.display_name,
    defaultFor: m.default_for.map((name) => TaskClass[name]),
    contextLength: m.context_length ?? 0,
    ...(m.pricing
      ? {
          pricing: {
            inputPerMillion: m.pricing.input_per_million,
            outputPerMillion: m.pricing.output_per_million,
          },
        }
      : {}),
  }));
}

/** One driver per response fixture: arms the stubs and performs the real HTTP call. */
const DRIVERS: Record<ResponseName, Driver> = {
  'list-models.ok.json': () => getModels(okCatalogue()),
  'list-models.empty.json': () => getModels([]),
  'list-models.503.json': () => {
    listModels.mockImplementationOnce(() => reject(Code.Unavailable, 'down'));
    return fetch(`${baseUrl()}/v1/models`, { headers: AUTH });
  },
  'unpin.200.json': () => {
    saved(true, 'unpin.200.json');
    return putJson(loadModelSelectionFixture('unpin.request.json'));
  },
  'set-model.200.json': () => {
    saved(true, 'set-model.200.json');
    return putJson(setReq());
  },
  'set-model.200-noop.json': () => {
    saved(false, 'set-model.200-noop.json');
    return putJson(setReq());
  },
  'set-model.400-half-set.json': () => putJson({ ...setReq(), model: '' }),
  'set-model.400-unknown-provider.json': () => putJson({ ...setReq(), provider: 'acme' }),
  'set-model.403.json': () => {
    registryError(Code.PermissionDenied, 'caller_not_allowed');
    return putJson(setReq());
  },
  'set-model.404.json': () => {
    registryError(Code.NotFound, 'agent not found');
    return putJson(setReq());
  },
  'set-model.409.json': () => {
    registryError(Code.Aborted, 'version_conflict');
    return putJson(setReq());
  },
  'set-model.422-eval-required.json': () => {
    registryError(Code.FailedPrecondition, 'eval_required');
    return putJson(setReq());
  },
  'set-model.422-eval-failed.json': () => {
    registryError(Code.FailedPrecondition, 'eval_failed');
    return putJson(setReq());
  },
  'set-model.502-read-failed.json': () => {
    setAgentModel.mockResolvedValueOnce({ changed: true });
    getAgent.mockImplementationOnce(() => reject(Code.Aborted, 'version_conflict'));
    return putJson(setReq());
  },
};

const RESPONSE_NAMES = Object.keys(DRIVERS) as ResponseName[];

/** Agents embedded in a body must carry exactly the contract's keys (Agent.strict()). */
function expectStrictAgents(live: unknown): void {
  const body = live as { agent?: unknown };
  const agents = Object.hasOwn(body, 'agent') ? [body.agent] : [live];
  for (const agent of agents) expect(Agent.strict().safeParse(agent).success).toBe(true);
}

describe('model-selection fixture coverage', () => {
  it('maps every fixture file on disk and nothing else', () => {
    expect(listModelSelectionFixtureFiles()).toEqual(Object.keys(MODEL_SELECTION_FIXTURES).sort());
  });

  it('has a driver for every response fixture and none for requests', () => {
    const responses = Object.entries(MODEL_SELECTION_FIXTURES)
      .filter(([, f]) => f.status !== null)
      .map(([name]) => name)
      .filter((name) => !(CONTRACT_ONLY as string[]).includes(name))
      .sort();
    expect([...RESPONSE_NAMES].sort()).toEqual(responses);
  });

  it('contract-only fixtures are mapped, parse, and a request without acknowledge still parses', () => {
    for (const name of CONTRACT_ONLY) expect(name in MODEL_SELECTION_FIXTURES).toBe(true);
    expect(loadModelSelectionFixture('set-model.request-acknowledged.json').acknowledge).toBe(true);
    expect(loadModelSelectionFixture('set-model.request.json').acknowledge).toBeUndefined();
    expect(loadModelSelectionFixture('set-model.400-model-not-available.json').code).toBe(
      'model_not_available',
    );
  });
});

describe('PUT /v1/agents/{id}/model request fixtures', () => {
  it.each(REQUEST_NAMES)('%s parses unchanged and is accepted by the route', async (name) => {
    saved(true, 'set-model.200.json');
    const parsed = loadModelSelectionFixture(name);
    expect(parsed).toStrictEqual(rawFixture(name));
    expect((await putJson(parsed)).status).toBe(200);
    expect(setAgentModel).toHaveBeenCalledWith({
      userId: USER_A,
      agentId: AGENT,
      provider: parsed.provider,
      model: parsed.model,
      expectedVersion: parsed.expected_version,
      acknowledge: false,
    });
  });
});

describe('model routes response fixtures', () => {
  it.each(RESPONSE_NAMES)('%s: live response matches the fixture and its schema', async (name) => {
    const { schema, status } = MODEL_SELECTION_FIXTURES[name];
    const res = await DRIVERS[name]();
    const live: unknown = await res.json();
    const raw = rawFixture(name);
    expect(res.status).toBe(status);
    expect(live).toStrictEqual(raw);
    expect(loadModelSelectionFixture(name)).toStrictEqual(raw);
    expect(schema.parse(live)).toStrictEqual(live);
    if (schema === Agent || name === 'set-model.409.json') expectStrictAgents(live);
  });
});
