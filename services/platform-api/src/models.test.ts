import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { TaskClass } from '@magnet/guard-proto';
import type { ModelGateway } from '@magnet/guard-proto';
import { loadModelSelectionFixture } from '@magnet/api-contract/fixtures';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createRoutes } from './routes.js';
import { stubAgents, stubDirectory, stubVerifier } from './test-helpers.js';

const listModels = vi.fn();
const client = { listModels } as unknown as Client<typeof ModelGateway>;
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
/** A task class value this build's generated enum does not define. */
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
        { provider: 'openai', model: 'gpt-5', displayName: 'gpt-5', defaultFor: [] },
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
        { provider: 'openai', model: 'gpt-5', display_name: 'gpt-5', default_for: [] },
      ],
    });
  });

  it('matches the contract list-models.ok.json fixture', async () => {
    const fixture = loadModelSelectionFixture('list-models.ok.json');
    listModels.mockResolvedValueOnce({
      models: fixture.models.map((m) => ({
        provider: m.provider,
        model: m.model,
        displayName: m.display_name,
        defaultFor: m.default_for.map((name) => TaskClass[name]),
      })),
    });
    const res = await fetch(`${withClient}/v1/models`, { headers: auth });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(fixture);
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
