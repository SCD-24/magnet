import { Code, ConnectError } from '@connectrpc/connect';
import { TaskClass } from '@magnet/guard-proto';
import type { RouteModelRequest } from '@magnet/guard-proto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DecisionError } from './decision/types.js';
import type { DecisionInput, DecisionResult } from './decision/types.js';
import type { GenerateDeps } from './deps.js';
import type { CatalogPricing } from './provider-catalog.js';
import { createRouteModel } from './route-model.js';
import type { ApiKeyCredential } from './vault-document.js';

const ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const TIMEOUT_MS = 3000;

const key: ApiKeyCredential = {
  kind: 'api_key',
  apiKey: 'sk-secret',
  keyHint: 'cret',
  connectedAt: 1,
};

const PRICES: Record<string, CatalogPricing> = {
  'anthropic:haiku': { inputPerMillion: 1, outputPerMillion: 5 },
  'anthropic:sonnet': { inputPerMillion: 3, outputPerMillion: 15 },
  'anthropic:opus': { inputPerMillion: 15, outputPerMillion: 75 },
  'openai:mini': { inputPerMillion: 0.25, outputPerMillion: 2 },
};

const TIERS = [
  { name: 'fast', provider: 'anthropic', model: 'haiku' },
  { name: 'balanced', provider: 'anthropic', model: 'sonnet' },
  { name: 'deep', provider: 'anthropic', model: 'opus' },
];

type Decide = (a: { userId: string }, i: DecisionInput, s: AbortSignal) => Promise<DecisionResult>;

const chose = (choice: string, confidence?: number): DecisionResult => ({
  choice,
  ...(confidence === undefined ? {} : { confidence }),
  inputTokens: 10,
  outputTokens: 2,
  costUsdMicros: 7,
  pricingKnown: true,
});

function setup(decideImpl?: Decide, routeMaxConcurrency = 8) {
  const store = {
    getConnection: vi.fn(async (_u: string, p: string) =>
      p === 'anthropic' ? { apiKey: key, authMode: 'api_key' } : undefined,
    ),
  };
  const catalog = {
    priceOf: vi.fn((p: string, _c: unknown, m: string) => PRICES[`${p}:${m}`]),
    has: vi.fn(async () => 'no'),
  };
  const decide = vi.fn<Decide>(decideImpl ?? (async (_a, i) => chose(i.options[0] ?? '', 0.9)));
  const adapter = () => ({ decide, listModels: vi.fn() });
  const deps = {
    store,
    subscriptionProviders: [],
    defaults: {
      frontier: [{ provider: 'anthropic', model: 'sonnet' }],
      cheap: [{ provider: 'anthropic', model: 'haiku' }],
    },
    allowlist: new Set(['anthropic:opus', 'anthropic:mystery', 'openai:mini']),
    catalog,
    decision: { typesafe: adapter(), openrouter: adapter(), chat: adapter() },
    routeMaxConcurrency,
    routeDecisionTimeoutMs: TIMEOUT_MS,
    logger: { info: vi.fn(), warn: vi.fn() },
  } as unknown as GenerateDeps;
  return { route: createRouteModel(deps), deps, decide };
}

const req = (over: object = {}) =>
  ({
    userId: ID,
    tiers: TIERS,
    decider: '',
    parentProvider: 'anthropic',
    parentModel: 'sonnet',
    taskClass: TaskClass.UNSPECIFIED,
    complexityHint: '',
    brief: 'summarise the file',
    grantedToolNames: ['read_file'],
    allowStronger: false,
    ...over,
  }) as unknown as RouteModelRequest;

const pick = (r: { provider: string; model: string; tier: string; source: string }) => ({
  provider: r.provider,
  model: r.model,
  tier: r.tier,
  source: r.source,
});

const PARENT = { provider: 'anthropic', model: 'sonnet', tier: 'balanced', source: 'parent' };

afterEach(() => {
  vi.useRealTimers();
});

describe('RouteModel tier filtering', () => {
  it('never returns a tier on a disconnected provider', async () => {
    const { route, decide } = setup();
    const tiers = [{ name: 'fast', provider: 'openai', model: 'mini' }, ...TIERS.slice(1)];
    const viaRule = await route(req({ tiers, complexityHint: 'low' }));
    expect(pick(viaRule)).toEqual(PARENT);
    await route(req({ tiers, decider: 'typesafe:jev' }));
    expect(decide.mock.calls[0]?.[1].options).toEqual(['balanced']);
  });

  it('refuses a pricier tier unless allow_stronger', async () => {
    const { route, decide } = setup();
    expect(pick(await route(req({ complexityHint: 'high' })))).toEqual(PARENT);
    const stronger = await route(req({ complexityHint: 'high', allowStronger: true }));
    expect(pick(stronger)).toEqual({
      provider: 'anthropic',
      model: 'opus',
      tier: 'deep',
      source: 'rule',
    });
    await route(req({ decider: 'typesafe:jev' }));
    expect(decide.mock.calls[0]?.[1].options).toEqual(['fast', 'balanced']);
  });

  it('returns the parent pair when a tier or the parent has no known price', async () => {
    const { route } = setup();
    const tiers = [{ name: 'fast', provider: 'anthropic', model: 'mystery' }, ...TIERS.slice(1)];
    expect(pick(await route(req({ tiers, complexityHint: 'low' })))).toEqual(PARENT);
    const unpricedParent = req({ parentModel: 'mystery', complexityHint: 'low' });
    expect(pick(await route(unpricedParent))).toEqual({
      provider: 'anthropic',
      model: 'mystery',
      tier: '',
      source: 'parent',
    });
  });
});

describe('RouteModel decision', () => {
  it('returns the parent pair with no hint and no decider', async () => {
    const { route, decide } = setup();
    expect(pick(await route(req()))).toEqual(PARENT);
    expect(decide).not.toHaveBeenCalled();
  });

  it('uses the class default as the parent when no pair is given', async () => {
    const { route } = setup();
    const r = await route(
      req({ parentProvider: '', parentModel: '', taskClass: TaskClass.TRIAGE }),
    );
    expect(pick(r)).toEqual({
      provider: 'anthropic',
      model: 'haiku',
      tier: 'fast',
      source: 'parent',
    });
  });

  it('maps the hint to its tier', async () => {
    const { route } = setup();
    const r = await route(req({ complexityHint: 'low' }));
    expect(pick(r)).toEqual({
      provider: 'anthropic',
      model: 'haiku',
      tier: 'fast',
      source: 'rule',
    });
  });

  it('uses the decider choice with its usage and cost', async () => {
    const { route, decide } = setup(async () => chose('fast', 0.8));
    const r = await route(req({ decider: 'chat:anthropic:haiku', complexityHint: 'high' }));
    expect(pick(r)).toEqual({
      provider: 'anthropic',
      model: 'haiku',
      tier: 'fast',
      source: 'decision',
    });
    expect(r).toMatchObject({
      confidence: 0.8,
      decisionInputTokens: 10,
      decisionOutputTokens: 2,
      decisionCostUsdMicros: 7n,
      decisionPricingKnown: true,
    });
    const input = decide.mock.calls[0]?.[1];
    expect(input?.model).toBe('anthropic:haiku');
    expect(input?.state).toContain('summarise the file');
    expect(input?.state).toContain('read_file');
  });

  it('falls back to the rule when confidence is under 0.5 or the decider fails', async () => {
    const low = setup(async () => chose('balanced', 0.4));
    const r = await low.route(req({ decider: 'typesafe:jev', complexityHint: 'low' }));
    expect(pick(r)).toMatchObject({ tier: 'fast', source: 'rule' });
    expect(r.decisionCostUsdMicros).toBe(7n);
    const failing = setup(async () => Promise.reject(new DecisionError('unavailable')));
    const f = await failing.route(req({ decider: 'openrouter:x', complexityHint: 'low' }));
    expect(pick(f)).toMatchObject({ tier: 'fast', source: 'rule' });
  });

  it('falls back to the rule when the decision times out', async () => {
    vi.useFakeTimers();
    const { route } = setup(() => new Promise<DecisionResult>(() => undefined));
    const pending = route(req({ decider: 'typesafe:jev', complexityHint: 'low' }));
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
    const r = await pending;
    expect(pick(r)).toMatchObject({ tier: 'fast', source: 'rule' });
    expect(r.decisionMs).toBe(TIMEOUT_MS);
  });

  it('uses the rule without calling the decider when its pool is full', async () => {
    let release: (r: DecisionResult) => void = () => undefined;
    const { route, decide } = setup(() => new Promise((res) => (release = res)), 1);
    const first = route(req({ decider: 'typesafe:jev' }));
    await vi.waitFor(() => expect(decide).toHaveBeenCalledTimes(1));
    const second = await route(req({ decider: 'typesafe:jev', complexityHint: 'low' }));
    expect(pick(second)).toMatchObject({ tier: 'fast', source: 'rule' });
    expect(decide).toHaveBeenCalledTimes(1);
    release(chose('fast', 1));
    expect(pick(await first)).toMatchObject({ tier: 'fast', source: 'decision' });
  });
});

describe('RouteModel validation', () => {
  const codeOf = async (p: Promise<unknown>): Promise<Code> =>
    ConnectError.from(await p.catch((e: unknown) => e)).code;

  it('rejects a bad user id, half-set parent, duplicate tier or malformed decider', async () => {
    const { route, deps } = setup();
    const bad = [
      req({ userId: 'nope' }),
      req({ parentModel: '' }),
      req({ tiers: [TIERS[0], TIERS[0]] }),
      req({ decider: 'typesafe:' }),
      req({ decider: 'nonsense' }),
    ];
    for (const r of bad) expect(await codeOf(route(r))).toBe(Code.InvalidArgument);
    expect(deps.store.getConnection).not.toHaveBeenCalled();
  });
});
