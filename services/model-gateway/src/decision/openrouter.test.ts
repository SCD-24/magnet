import { describe, expect, it, vi } from 'vitest';
import { ID, apiKey } from '../generate.test.helpers.js';
import { OPENROUTER_DECISION_MODELS, createOpenrouterDecisionAdapter } from './openrouter.js';
import { DecisionError } from './types.js';
import type { DecisionErrorKind, DecisionInput } from './types.js';

const KEY = 'sk-or-secret';
const auth = { userId: ID };
const input: DecisionInput = {
  model: 'typesafe/jev-1.13',
  state: 'build a parser',
  options: ['fast', 'strong'],
};

function reply(choice: string, cost?: number) {
  return {
    model: 'typesafe/jev-1.13-20260917',
    answers: { decision: { type: 'choice', choice, confidence: 0.9, probabilities: {} } },
    usage: { input_tokens: 500, output_tokens: 3, ...(cost === undefined ? {} : { cost }) },
  };
}

function setup(fetchImpl: (url: string, init: RequestInit) => Promise<Response>, connected = true) {
  const store = { get: vi.fn(async () => (connected ? apiKey(KEY) : undefined)) };
  const fetchMock = vi.fn(fetchImpl);
  const adapter = createOpenrouterDecisionAdapter({
    store,
    baseUrl: 'http://or:2/api/v1/',
    fetch: fetchMock as unknown as typeof fetch,
  });
  return { adapter, store, fetchMock };
}

const json =
  (body: unknown, status = 200) =>
  async () =>
    new Response(JSON.stringify(body), { status });

async function kindOf(p: Promise<unknown>): Promise<DecisionErrorKind | undefined> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  return err instanceof DecisionError ? err.kind : undefined;
}

describe('OpenRouter decision adapter', () => {
  it('posts to /systemone with the user OpenRouter key and reads usage.cost', async () => {
    const { adapter, store, fetchMock } = setup(json(reply('fast', 0.0000425)));
    const res = await adapter.decide(auth, input, new AbortController().signal);
    expect(res).toEqual({
      choice: 'fast',
      confidence: 0.9,
      inputTokens: 500,
      outputTokens: 3,
      costUsdMicros: 43,
      pricingKnown: true,
    });
    expect(store.get).toHaveBeenCalledWith(ID, 'openrouter');
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://or:2/api/v1/systemone');
    expect(init.headers).toMatchObject({ Authorization: `Bearer ${KEY}` });
    expect(JSON.parse(init.body as string)).toMatchObject({ model: 'typesafe/jev-1.13' });
  });

  it('reports pricing unknown when usage.cost is absent', async () => {
    const { adapter } = setup(json(reply('strong')));
    const res = await adapter.decide(auth, input, new AbortController().signal);
    expect([res.costUsdMicros, res.pricingKnown]).toEqual([0, false]);
  });

  it('rejects an answer outside the options', async () => {
    const { adapter } = setup(json(reply('fast; also strong', 0.1)));
    expect(await kindOf(adapter.decide(auth, input, new AbortController().signal))).toBe(
      'invalid_answer',
    );
  });

  it('fails with timeout when the signal aborts the request', async () => {
    const { adapter } = setup(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
    );
    const ctl = new AbortController();
    const pending = adapter.decide(auth, input, ctl.signal);
    ctl.abort();
    expect(await kindOf(pending)).toBe('timeout');
  });

  it('maps a 401 to unauthorized', async () => {
    const { adapter } = setup(json({ error: 'no' }, 401));
    expect(await kindOf(adapter.decide(auth, input, new AbortController().signal))).toBe(
      'unauthorized',
    );
  });

  it('lists the System One models only when OpenRouter is connected', async () => {
    const { adapter, fetchMock } = setup(json({}));
    expect(await adapter.listModels(auth)).toEqual(
      OPENROUTER_DECISION_MODELS.map((m) => ({ provider: 'openrouter', model: m, displayName: m })),
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await setup(json({}), false).adapter.listModels(auth)).toEqual([]);
  });
});
