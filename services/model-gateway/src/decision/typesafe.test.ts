import { describe, expect, it, vi } from 'vitest';
import { ID, apiKey } from '../generate.test.helpers.js';
import { createTypesafeDecisionAdapter } from './typesafe.js';
import { DecisionError } from './types.js';
import type { DecisionErrorKind, DecisionInput } from './types.js';

const KEY = 'ts-secret-key';
const BASE = 'http://ts:1/';
const auth = { userId: ID };
const input: DecisionInput = {
  model: 'jev-latest',
  state: 'build a parser',
  options: ['fast', 'strong'],
};

function reply(choice: string) {
  return {
    model: 'jev-1.13.0',
    answers: {
      decision: {
        type: 'choice',
        choice,
        confidence: 0.7,
        probabilities: { fast: 0.7, strong: 0.3 },
      },
    },
    usage: { input_tokens: 1000, output_tokens: 12 },
  };
}

function setup(fetchImpl: (url: string, init: RequestInit) => Promise<Response>, connected = true) {
  const store = { get: vi.fn(async () => (connected ? apiKey(KEY) : undefined)) };
  const fetchMock = vi.fn(fetchImpl);
  const adapter = createTypesafeDecisionAdapter({
    store,
    baseUrl: BASE,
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

describe('TypeSafe decision adapter', () => {
  it('posts one choice question with the user key and prices the jev input tokens', async () => {
    const { adapter, store, fetchMock } = setup(json(reply('strong')));
    const res = await adapter.decide(auth, input, new AbortController().signal);
    expect(res).toEqual({
      choice: 'strong',
      confidence: 0.7,
      inputTokens: 1000,
      outputTokens: 12,
      costUsdMicros: 42,
      pricingKnown: true,
    });
    expect(store.get).toHaveBeenCalledWith(ID, 'typesafe');
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://ts:1/v1/systemone');
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({ Authorization: `Bearer ${KEY}` });
    expect(JSON.parse(init.body as string)).toEqual({
      model: 'jev-latest',
      state: 'build a parser',
      questions: {
        decision: {
          type: 'choice',
          instructions: expect.any(String),
          criteria: { fast: null, strong: null },
        },
      },
    });
  });

  it('rejects an answer that is not exactly one of the options', async () => {
    const { adapter } = setup(json(reply('Strong')));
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

  it.each([
    [401, 'unauthorized'],
    [429, 'rate_limited'],
    [529, 'overloaded'],
    [500, 'unavailable'],
  ])('maps HTTP %i to %s without leaking the key', async (status, kind) => {
    const { adapter } = setup(json({ detail: 'no' }, status));
    const err = await adapter.decide(auth, input, new AbortController().signal).catch((e) => e);
    expect(err).toBeInstanceOf(DecisionError);
    expect((err as DecisionError).kind).toBe(kind);
    expect(String(err)).not.toContain(KEY);
  });

  it('rejects bad input and a missing credential before any call', async () => {
    const { adapter, fetchMock } = setup(json(reply('fast')), false);
    const signal = new AbortController().signal;
    const dup = { ...input, options: ['fast', 'fast'] };
    expect(await kindOf(adapter.decide(auth, dup, signal))).toBe('invalid_input');
    expect(await kindOf(adapter.decide({ userId: 'x' }, input, signal))).toBe('invalid_input');
    expect(await kindOf(adapter.decide(auth, input, signal))).toBe('not_connected');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('lists models from GET /v1/models, and nothing when not connected', async () => {
    const body = { models: [{ name: 'jev-latest', description: 'd', release_date: '2026-09-15' }] };
    const { adapter, fetchMock } = setup(json(body));
    expect(await adapter.listModels(auth)).toEqual([
      { provider: 'typesafe', model: 'jev-latest', displayName: 'jev-latest' },
    ]);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect([url, init.method]).toEqual(['http://ts:1/v1/models', 'GET']);
    expect(await setup(json(body), false).adapter.listModels(auth)).toEqual([]);
  });

  it.each(['decide', 'listModels'] as const)(
    '%s: refuses redirects so the bearer key cannot follow one to another host',
    async (op) => {
      // Emulates fetch on a 302: `redirect: 'error'` rejects, any other mode would resend the
      // Authorization header to the redirect target.
      const forwarded: (string | null)[] = [];
      const { adapter, fetchMock } = setup(async (_url, init) => {
        if (init.redirect === 'error') throw new TypeError('fetch failed: unexpected redirect');
        forwarded.push(new Headers(init.headers).get('Authorization'));
        return new Response('{}');
      });
      const call =
        op === 'decide'
          ? adapter.decide(auth, input, new AbortController().signal)
          : adapter.listModels(auth);
      expect(await kindOf(call)).toBe('unavailable');
      expect((fetchMock.mock.calls[0] as [string, RequestInit])[1].redirect).toBe('error');
      expect(forwarded).toEqual([]);
    },
  );
});
