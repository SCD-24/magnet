import { Outcome, TaskClass } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import type { PrepareSubAgentInput } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prepareSubAgent } from './sub-agent.js';
import type { ModelRouter, RouteModelAnswer } from './sub-agent-types.js';

const mocks = vi.hoisted(() => ({ created: vi.fn() }));

vi.mock('@magnet/db', () => ({
  withUserContext: (pool: { client: unknown }, _u: string, fn: (c: unknown) => unknown) =>
    fn(pool.client),
  skillsForAgent: () => Promise.resolve([]),
}));
vi.mock('./room-routing.js', () => ({ loadRoom: () => Promise.resolve(undefined) }));
vi.mock('./agent-wake.js', () => ({ createDelegatedTask: mocks.created }));
vi.mock('./routing-version.js', async (original) => ({
  ...(await original<object>()),
  pinnableVersionOf: () => Promise.resolve(3),
}));

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FB3';
const REQUEST = '01ARZ3NDEKTSV4RRFFQ69G5FB4';

const ALLOW = { outcome: Outcome.ALLOW, approvalId: '', reason: '' } as ActionOutcome;
const TIERS = {
  deep: { provider: 'anthropic', model: 'opus' },
  fast: { provider: 'anthropic', model: 'haiku' },
  balanced: { provider: 'anthropic', model: 'sonnet' },
};
const ROUTING = {
  tiers: TIERS,
  decider_source: null,
  decider_provider: null,
  decider_model: null,
  allow_stronger: false,
};
const AGENT_PAIR = { modelProvider: 'anthropic', modelId: 'sonnet' };
/** Insert parameters from model_tier on (see INSERT_SUB_AGENT). */
const MODEL_AT = 14;
/** The model parameters: model_tier to decision_confidence. */
const MODEL_PARAMS = 7;

const answer = (over: Partial<RouteModelAnswer> = {}): RouteModelAnswer => ({
  ...{ provider: 'anthropic', model: 'haiku', tier: 'fast', source: 'rule' },
  ...{ confidence: 0, decisionMs: 2, decisionInputTokens: 0, decisionOutputTokens: 0 },
  ...{ decisionCostUsdMicros: 0n, decisionPricingKnown: false },
  ...over,
});

interface Opts {
  routing?: Record<string, unknown>;
  parentSub?: Record<string, unknown>;
  agent?: { modelProvider?: string; modelId?: string; modelClass?: string };
  route?: ModelRouter['routeModel'];
}

function setup(opts: Opts = {}) {
  const inserts: unknown[][] = [];
  const events: unknown[][] = [];
  const query = vi.fn((text: string, params: unknown[] = []) => {
    let r: unknown[] = [];
    if (text.includes('t.delegation_depth')) {
      r = [{ hop: 0, correlation_id: null, delegation_depth: 0, thread_id: THREAD }];
    } else if (text.includes('runtime.user_model_routing')) {
      r = opts.routing === undefined ? [] : [opts.routing];
    } else if (text.includes('FROM runtime.sub_agent WHERE child_task_id')) {
      r = opts.parentSub === undefined ? [] : [opts.parentSub];
    } else if (text.includes('JOIN runtime.task')) {
      const row = inserts.find((p) => p[5] === `child-${String(params[0])}`);
      r = row === undefined ? [] : [{ id: row[0], child_task_id: row[5], name: row[8], brief: '' }];
    } else if (text.includes('count(*)')) {
      r = [{ n: 0 }];
    } else if (text.includes('INSERT INTO runtime.sub_agent')) {
      inserts.push(params);
    } else if (text.includes('INSERT INTO event_log.event')) {
      events.push(params);
    }
    return Promise.resolve({ rows: r, rowCount: r.length });
  });
  const routeModel = vi.fn(opts.route ?? (() => Promise.resolve(answer())));
  const prepare = prepareSubAgent({
    pool: { client: { query } } as unknown as pg.Pool,
    agents: {
      getAgent: () =>
        Promise.resolve({
          tools: [{ toolId: 'web', version: 1, actions: ['read'] }],
          ...opts.agent,
        }),
    },
    guard: { proposeAction: () => Promise.resolve(ALLOW) },
    newId: () => 'sub-1',
    limits: { maxConcurrent: 20, maxDepth: 3, maxTotal: 50 },
    modelGateway: { routeModel },
  });
  return { prepare, inserts, events, routeModel };
}

const request = (complexity?: string): PrepareSubAgentInput => ({
  ...{ userId: USER, taskId: TASK, parentAgentId: AGENT, definitionVersion: '3' },
  ...{ requestId: REQUEST, threadId: THREAD },
  input: {
    ...{ name: 'scout', brief: 'find it', tools: [{ tool_id: 'web', actions: ['read'] }] },
    ...{ skills: [], ...(complexity === undefined ? {} : { complexity }) },
  },
});

/** The model columns of the one inserted sub-agent row. */
const stored = (s: ReturnType<typeof setup>) =>
  s.inserts[0]?.slice(MODEL_AT, MODEL_AT + MODEL_PARAMS);

beforeEach(() => {
  mocks.created
    .mockReset()
    .mockImplementation((_c, _d, d: { row: { id: string } }) =>
      Promise.resolve(`child-${d.row.id}`),
    );
});

describe('prepareSubAgent model routing', () => {
  it('without a routing row stores the parent pair and calls no gateway', async () => {
    const s = setup({ agent: AGENT_PAIR });
    expect(await s.prepare(request('low'))).toMatchObject({ status: 'started' });
    expect(s.routeModel).not.toHaveBeenCalled();
    expect(stored(s)).toEqual([null, 'anthropic', 'sonnet', 'parent', 'low', null, null]);
  });

  it('hint low stores the fast pair the gateway routed to', async () => {
    const s = setup({ routing: ROUTING, agent: AGENT_PAIR });
    await s.prepare(request('low'));
    expect(s.routeModel).toHaveBeenCalledWith(
      expect.objectContaining({
        ...{ userId: USER, decider: '', complexityHint: 'low', allowStronger: false },
        ...{ parentProvider: 'anthropic', parentModel: 'sonnet', brief: 'find it' },
        ...{ grantedToolNames: ['web'] },
        tiers: [
          { name: 'fast', provider: 'anthropic', model: 'haiku' },
          { name: 'balanced', provider: 'anthropic', model: 'sonnet' },
          { name: 'deep', provider: 'anthropic', model: 'opus' },
        ],
      }),
      expect.objectContaining({ timeoutMs: expect.any(Number) as unknown }),
    );
    expect(stored(s)).toEqual(['fast', 'anthropic', 'haiku', 'rule', 'low', 2, 0]);
    expect(s.events).toEqual([]);
  });

  it('a gateway error stores source parent with the parent pair and still spawns', async () => {
    const route = () => Promise.reject(new Error('unavailable'));
    const s = setup({ routing: ROUTING, agent: AGENT_PAIR, route });
    expect(await s.prepare(request('high'))).toMatchObject({ status: 'started' });
    expect(stored(s)).toEqual([null, 'anthropic', 'sonnet', 'parent', 'high', null, null]);
  });

  it('caps a nested spawn against its direct parent sub-agent stored pair', async () => {
    const parentSub = {
      ...{ id: 'p', root_task_id: 'root', depth: 1, skills: [] },
      ...{ tools_ceiling: [{ tool_id: 'web', actions: ['read'] }] },
      ...{ model_provider: 'anthropic', model_id: 'haiku' },
    };
    const s = setup({ routing: ROUTING, agent: AGENT_PAIR, parentSub });
    await s.prepare(request());
    expect(s.routeModel.mock.calls[0]?.[0]).toMatchObject({
      ...{ parentProvider: 'anthropic', parentModel: 'haiku', complexityHint: '' },
    });
  });

  it('routes a delegated recipient against its own model, else its task class', async () => {
    const own = setup({ routing: ROUTING, agent: { modelProvider: 'openai', modelId: 'gpt' } });
    await own.prepare(request());
    expect(own.routeModel.mock.calls[0]?.[0]).toMatchObject({
      ...{ parentProvider: 'openai', parentModel: 'gpt' },
    });
    const byClass = setup({ routing: ROUTING, agent: { modelClass: 'coordinator' } });
    await byClass.prepare(request());
    expect(byClass.routeModel.mock.calls[0]?.[0]).toMatchObject({
      ...{ parentProvider: '', parentModel: '', taskClass: TaskClass.COORDINATOR },
    });
  });

  it('records a decision with usage as one untrusted step.model_call on the parent task', async () => {
    const routing = {
      ...ROUTING,
      ...{ decider_source: 'chat', decider_provider: 'openai', decider_model: 'mini' },
    };
    const decided = answer({ source: 'decision', confidence: 0.9, decisionInputTokens: 30 });
    const route = () =>
      Promise.resolve({ ...decided, decisionOutputTokens: 4, decisionCostUsdMicros: 12n });
    const s = setup({ routing, agent: AGENT_PAIR, route });
    await s.prepare(request());
    expect(s.routeModel.mock.calls[0]?.[0]).toMatchObject({ decider: 'chat:openai:mini' });
    expect(stored(s)).toEqual(['fast', 'anthropic', 'haiku', 'decision', null, 2, 0.9]);
    expect(s.events).toHaveLength(1);
    const [, agentId, taskId, type, payload, , , trust] = s.events[0] ?? [];
    expect({ agentId, taskId, type, trust }).toEqual({
      ...{ agentId: AGENT, taskId: TASK, type: 'step.model_call', trust: 'untrusted' },
    });
    expect(JSON.parse(String(payload))).toMatchObject({
      ...{ taskId: TASK, provider: 'openai', model: 'mini', inputTokens: 30, outputTokens: 4 },
      ...{ costUsdMicros: 12, pricingKnown: false },
    });
  });

  it('a retry with the same request id makes no second RouteModel call', async () => {
    const s = setup({ routing: ROUTING, agent: AGENT_PAIR });
    const first = await s.prepare(request('low'));
    const again = await s.prepare(request('low'));
    expect(again).toMatchObject({ status: 'started' });
    expect(first.status === 'started' && again.status === 'started').toBe(true);
    expect(s.routeModel).toHaveBeenCalledTimes(1);
    expect(s.inserts).toHaveLength(1);
  });
});
