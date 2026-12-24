import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { TaskClass } from '@magnet/guard-proto';
import type { ModelGateway } from '@magnet/guard-proto';
import { ListModelsResponse } from '@magnet/api-contract';
import { ListEmbeddingModelsResponse } from '@magnet/api-contract/retrieval';
import { loadModelSelectionFixture } from '@magnet/api-contract/fixtures';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createRoutes } from './routes.js';
import { stubAgents, stubDirectory, stubVerifier } from './test-helpers.js';

const listModels = vi.fn();
const listEmbeddingModels = vi.fn();
const client = { listModels, listEmbeddingModels } as unknown as Client<typeof ModelGateway>;
const servers: HttpServer[] = [];
let withClient: string;
let withoutClient: string;

async function serve(models?: Client<typeof ModelGateway>): Promise<string> {
  const server = await startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'silent'),
    handler: createRoutes({
      verifier: stubVerifier,
      userDirectory: stubDirectory({ a: 'user-a' }, 'agent-a'),
      agents: stubAgents(() => ({ agents: [] })),
      pool: {} as pg.Pool,
      webOrigin: 'https://app.example',
      ...(models ? { models } : {}),
    }),
  });
  servers.push(server);
  return `http://127.0.0.1:${server.port}`;
}

const auth = { authorization: 'Bearer good-a' };
const UNKNOWN_TASK_CLASS = 99 as TaskClass;

beforeAll(async () => {
  withClient = await serve(client);
  withoutClient = await serve();
});

afterAll(async () => {
  await Promise.all(servers.map((s) => s.close()));
});

describe('GET /v1/models', () => {
  it('maps the catalogue and task class names', async () => {
    listModels.mockResolvedValueOnce({
      models: [
        {
          provider: 'anthropic',
          model: 'big',
          displayName: 'Big',
          defaultFor: [TaskClass.COORDINATOR, TaskClass.TRIAGE],
        },
        {
          provider: 'openai',
          model: 'gpt-5',
          displayName: 'gpt-5',
          defaultFor: [],
          supportsEffort: false,
        },
      ],
    });
    const res = await fetch(`${withClient}/v1/models`, { headers: auth });
    expect(listModels).toHaveBeenLastCalledWith({ userId: 'user-a' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      models: [
        {
          provider: 'anthropic',
          model: 'big',
          display_name: 'Big',
          default_for: ['COORDINATOR', 'TRIAGE'],
        },
        {
          provider: 'openai',
          model: 'gpt-5',
          display_name: 'gpt-5',
          default_for: [],
          supports_effort: false,
        },
      ],
    });
  });

  it('maps context_length, pricing and degraded when present', async () => {
    listModels.mockResolvedValueOnce({
      degraded: true,
      models: [
        {
          provider: 'openrouter',
          model: 'meta-llama/llama-3.1-70b-instruct',
          displayName: 'Llama',
          defaultFor: [],
          contextLength: 131072,
          supportsEffort: true,
          pricing: { inputPerMillion: 0.5, outputPerMillion: 0.75 },
        },
      ],
    });
    const json: unknown = await (await fetch(`${withClient}/v1/models`, { headers: auth })).json();
    const body = ListModelsResponse.parse(json);
    expect(body).toEqual({
      degraded: true,
      models: [
        {
          provider: 'openrouter',
          model: 'meta-llama/llama-3.1-70b-instruct',
          display_name: 'Llama',
          default_for: [],
          context_length: 131072,
          supports_effort: true,
          pricing: { input_per_million: 0.5, output_per_million: 0.75 },
        },
      ],
    });
  });

  it('omits context_length, pricing and degraded when unknown', async () => {
    listModels.mockResolvedValueOnce({
      degraded: false,
      models: [{ provider: 'p', model: 'm', displayName: 'M', defaultFor: [], contextLength: 0 }],
    });
    const json: unknown = await (await fetch(`${withClient}/v1/models`, { headers: auth })).json();
    const body = ListModelsResponse.parse(json);
    expect(json).toEqual(body);
    expect(json).not.toHaveProperty('degraded');
    expect(body.models[0]).not.toHaveProperty('context_length');
    expect(body.models[0]).not.toHaveProperty('pricing');
  });

  it('matches the contract list-models.503.json fixture', async () => {
    listModels.mockRejectedValueOnce(new ConnectError('down', Code.Unavailable));
    const res = await fetch(`${withClient}/v1/models`, { headers: auth });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual(loadModelSelectionFixture('list-models.503.json'));
  });

  it('de-duplicates, drops UNSPECIFIED/unknown and orders default_for by enum value', async () => {
    listModels.mockResolvedValueOnce({
      models: [
        {
          provider: 'p',
          model: 'm',
          displayName: 'M',
          defaultFor: [
            TaskClass.TRIAGE,
            TaskClass.COORDINATOR,
            TaskClass.TRIAGE,
            TaskClass.UNSPECIFIED,
            UNKNOWN_TASK_CLASS,
          ],
        },
      ],
    });
    const res = await fetch(`${withClient}/v1/models`, { headers: auth });
    const body = (await res.json()) as { models: { default_for: string[] }[] };
    expect(body.models[0]?.default_for).toEqual(['COORDINATOR', 'TRIAGE']);
  });

  it('answers 503 when the gateway is unavailable', async () => {
    listModels.mockRejectedValueOnce(new ConnectError('down', Code.Unavailable));
    const res = await fetch(`${withClient}/v1/models`, { headers: auth });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      code: 'unavailable',
      message: 'model gateway unavailable',
    });
  });

  it('answers 502 on any other gateway error', async () => {
    listModels.mockRejectedValueOnce(new ConnectError('boom', Code.Internal));
    const res = await fetch(`${withClient}/v1/models`, { headers: auth });
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ code: 'bad_gateway', message: 'model gateway error' });
  });

  it('answers 503 when no gateway client is configured', async () => {
    const res = await fetch(`${withoutClient}/v1/models`, { headers: auth });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      code: 'unavailable',
      message: 'model gateway not configured',
    });
  });

  it('requires a bearer token', async () => {
    const res = await fetch(`${withClient}/v1/models`);
    expect(res.status).toBe(401);
  });

  it('does not accept POST', async () => {
    const res = await fetch(`${withClient}/v1/models`, { method: 'POST', headers: auth });
    expect(res.status).toBe(404);
  });
});

describe('GET /v1/embedding-models', () => {
  it('maps embedding models, context_length, pricing and degraded', async () => {
    listEmbeddingModels.mockResolvedValueOnce({
      degraded: true,
      models: [
        {
          provider: 'openrouter',
          model: 'openai/text-embedding-3-small',
          displayName: 'OpenAI: Text Embedding 3 Small',
          contextLength: 8191,
          pricing: { inputPerMillion: 0.02, outputPerMillion: 0 },
        },
        {
          provider: 'openai',
          model: 'text-embedding-3-large',
          displayName: 'text-embedding-3-large',
          contextLength: 0,
        },
      ],
    });
    const res = await fetch(`${withClient}/v1/embedding-models`, { headers: auth });
    expect(listEmbeddingModels).toHaveBeenLastCalledWith({ userId: 'user-a' });
    expect(res.status).toBe(200);
    const body = ListEmbeddingModelsResponse.parse(await res.json());
    expect(body).toEqual({
      degraded: true,
      models: [
        {
          provider: 'openrouter',
          model: 'openai/text-embedding-3-small',
          display_name: 'OpenAI: Text Embedding 3 Small',
          context_length: 8191,
          pricing: { input_per_million: 0.02, output_per_million: 0 },
        },
        {
          provider: 'openai',
          model: 'text-embedding-3-large',
          display_name: 'text-embedding-3-large',
        },
      ],
    });
  });

  it('answers 503 when unavailable or unconfigured, 502 on internal error, 401 without token', async () => {
    listEmbeddingModels.mockRejectedValueOnce(new ConnectError('down', Code.Unavailable));
    expect((await fetch(`${withClient}/v1/embedding-models`, { headers: auth })).status).toBe(503);
    listEmbeddingModels.mockRejectedValueOnce(new ConnectError('boom', Code.Internal));
    expect((await fetch(`${withClient}/v1/embedding-models`, { headers: auth })).status).toBe(502);
    expect((await fetch(`${withoutClient}/v1/embedding-models`, { headers: auth })).status).toBe(
      503,
    );
    expect((await fetch(`${withClient}/v1/embedding-models`)).status).toBe(401);
    expect(
      (await fetch(`${withClient}/v1/embedding-models`, { method: 'POST', headers: auth })).status,
    ).toBe(404);
  });
});
