import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { AgentUsage } from '@magnet/api-contract';
import type { Agents } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveUsageRange, sumTotals } from './agent-usage.js';
import { createRoutes } from './routes.js';
import { stubAgents, stubDirectory, stubVerifier } from './test-helpers.js';

const NOW = Date.parse('2025-06-30T12:00:00.000Z');
const DAY_MS = 86_400_000;
const DEFAULT_DAYS = 30;
const MAX_DAYS = 93;
const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const HTTP_BAD_GATEWAY = 502;
const USER = ulid();
const AGENT = ulid();

const params = (o: Record<string, string>): URLSearchParams => new URLSearchParams(o);
const isError = (r: ReturnType<typeof resolveUsageRange>): boolean => 'error' in r;

describe('resolveUsageRange', () => {
  it('defaults to the 30 days ending now', () => {
    const r = resolveUsageRange(params({}), NOW);
    expect(r).toEqual({ from: new Date(NOW - DEFAULT_DAYS * DAY_MS), to: new Date(NOW) });
  });

  it('defaults from to 30 days before an explicit to', () => {
    const r = resolveUsageRange(params({ to: '2025-03-31T00:00:00Z' }), NOW);
    expect(r).toEqual({
      from: new Date('2025-03-01T00:00:00Z'),
      to: new Date('2025-03-31T00:00:00Z'),
    });
  });

  it('accepts exactly 93 days and rejects one millisecond more', () => {
    const to = '2025-06-30T00:00:00.000Z';
    const edge = new Date(Date.parse(to) - MAX_DAYS * DAY_MS);
    expect(isError(resolveUsageRange(params({ from: edge.toISOString(), to }), NOW))).toBe(false);
    const over = new Date(edge.getTime() - 1).toISOString();
    expect(resolveUsageRange(params({ from: over, to }), NOW)).toEqual({
      error: 'range must not exceed 93 days',
    });
  });

  it('rejects an empty or inverted window', () => {
    const t = '2025-06-01T00:00:00Z';
    expect(isError(resolveUsageRange(params({ from: t, to: t }), NOW))).toBe(true);
    const inverted = params({ from: '2025-06-02T00:00:00Z', to: t });
    expect(resolveUsageRange(inverted, NOW)).toEqual({ error: 'from must be before to' });
  });

  it('rejects a from older than 93 days when to defaults to now', () => {
    expect(isError(resolveUsageRange(params({ from: '2025-01-01T00:00:00Z' }), NOW))).toBe(true);
  });

  it('rejects malformed timestamps and unknown parameters', () => {
    expect(isError(resolveUsageRange(params({ from: 'yesterday' }), NOW))).toBe(true);
    expect(isError(resolveUsageRange(params({ to: '2025-06-01' }), NOW))).toBe(true);
    expect(isError(resolveUsageRange(params({ limit: '5' }), NOW))).toBe(true);
  });
});

describe('sumTotals', () => {
  const m = (over: Partial<Parameters<typeof sumTotals>[0][number]>) => ({
    provider: 'p',
    model: 'm',
    calls: 1,
    input_tokens: 10,
    output_tokens: 1,
    cache_read_tokens: 2,
    cache_write_tokens: 3,
    cost_usd_micros: 100,
    cost_complete: true,
    ...over,
  });

  it('is zero and complete with no models', () => {
    expect(sumTotals([])).toEqual({
      calls: 0,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      cost_usd_micros: 0,
      cost_complete: true,
    });
  });

  it('adds every figure and is incomplete if any model is', () => {
    const t = sumTotals([m({}), m({ model: 'n', calls: 2, cost_complete: false })]);
    expect(t).toEqual({
      calls: 3,
      input_tokens: 20,
      output_tokens: 2,
      cache_read_tokens: 4,
      cache_write_tokens: 6,
      cost_usd_micros: 200,
      cost_complete: false,
    });
  });
});

describe('GET /v1/agents/{id}/usage', () => {
  const getAgent = vi.fn();
  const query = vi.fn();
  let server: HttpServer;
  let base: string;
  const pool = {
    connect: () => Promise.resolve({ query, release: () => undefined }),
  } as unknown as pg.Pool;
  const get = (path: string, user = 'a'): Promise<Response> =>
    fetch(`${base}${path}`, { headers: { authorization: `Bearer good-${user}` } });
  const codeOf = async (res: Response): Promise<string> =>
    ((await res.json()) as { code: string }).code;
  const row = {
    provider: 'p-1',
    model: 'm-1',
    calls: 2,
    input_tokens: '300',
    output_tokens: '30',
    cache_read_tokens: '0',
    cache_write_tokens: '0',
    cost_usd_micros: '4000',
    cost_complete: true,
  };

  beforeAll(async () => {
    server = await startHttpServer({
      service: 'platform-api',
      port: 0,
      host: '127.0.0.1',
      logger: createLogger('test', 'silent'),
      handler: createRoutes({
        verifier: stubVerifier,
        userDirectory: stubDirectory({ a: USER }, USER),
        agents: { ...stubAgents(() => ({})), getAgent } as unknown as Client<typeof Agents>,
        pool,
        webOrigin: 'https://app.example',
        now: () => NOW,
      }),
    });
    base = `http://127.0.0.1:${server.port}`;
  });
  afterAll(async () => {
    await server.close();
  });
  beforeEach(() => {
    getAgent.mockReset().mockResolvedValue({});
    query
      .mockReset()
      .mockImplementation((sql: string) =>
        Promise.resolve({ rows: sql.includes('step.model_call') ? [row] : [] }),
      );
  });

  it('returns a contract-valid response with converted numbers and totals', async () => {
    const res = await get(`/v1/agents/${AGENT}/usage`);
    expect(res.status).toBe(HTTP_OK);
    const body = AgentUsage.parse(await res.json());
    expect(body).toMatchObject({
      agent_id: AGENT,
      from: new Date(NOW - DEFAULT_DAYS * DAY_MS).toISOString(),
      to: new Date(NOW).toISOString(),
    });
    expect(body.by_model).toEqual([
      {
        ...{ provider: 'p-1', model: 'm-1', calls: 2, input_tokens: 300, output_tokens: 30 },
        ...{ cache_read_tokens: 0, cache_write_tokens: 0, cost_usd_micros: 4000 },
        cost_complete: true,
      },
    ]);
    expect(body.totals).toMatchObject({ calls: 2, input_tokens: 300, cost_usd_micros: 4000 });
    expect(getAgent).toHaveBeenCalledWith({ userId: USER, agentId: AGENT });
  });

  it('queries with the tenant, agent and window', async () => {
    await get(`/v1/agents/${AGENT}/usage`);
    const call = query.mock.calls.find(([sql]) => String(sql).includes('step.model_call'));
    expect(call?.[1]).toEqual([USER, AGENT, new Date(NOW - DEFAULT_DAYS * DAY_MS), new Date(NOW)]);
  });

  it('answers zero totals, complete cost and no models when there are no calls', async () => {
    query.mockImplementation(() => Promise.resolve({ rows: [] }));
    const body = AgentUsage.parse(await (await get(`/v1/agents/${AGENT}/usage`)).json());
    expect(body.by_model).toEqual([]);
    expect(body.totals).toMatchObject({ calls: 0, cost_usd_micros: 0, cost_complete: true });
  });

  it('answers 400 for a bad id or window without touching the registry', async () => {
    const bad = await get('/v1/agents/nope/usage');
    expect([bad.status, await codeOf(bad)]).toEqual([HTTP_BAD_REQUEST, 'invalid_id']);
    const range = await get(`/v1/agents/${AGENT}/usage?from=2020-01-01T00:00:00Z`);
    expect([range.status, await codeOf(range)]).toEqual([HTTP_BAD_REQUEST, 'invalid_argument']);
    expect(getAgent).not.toHaveBeenCalled();
  });

  it('answers 404 for an agent the registry does not return, without querying events', async () => {
    getAgent.mockRejectedValue(new ConnectError('nope', Code.NotFound));
    const res = await get(`/v1/agents/${AGENT}/usage`);
    expect(res.status).toBe(HTTP_NOT_FOUND);
    expect(await codeOf(res)).toBe('not_found');
    expect(query).not.toHaveBeenCalled();
  });

  it('answers 502 when the registry fails', async () => {
    getAgent.mockRejectedValue(new Error('boom'));
    const res = await get(`/v1/agents/${AGENT}/usage`);
    expect(res.status).toBe(HTTP_BAD_GATEWAY);
  });

  it('requires authentication', async () => {
    const res = await fetch(`${base}/v1/agents/${AGENT}/usage`);
    expect(res.status).toBe(HTTP_UNAUTHORIZED);
  });
});
