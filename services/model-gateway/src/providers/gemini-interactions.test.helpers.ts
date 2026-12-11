import { vi } from 'vitest';
import type { Mock } from 'vitest';
import { createGeminiInteractionsAdapter } from './gemini-interactions.js';
import type { GeminiInteractionsOptions } from './gemini-interactions.js';
import type { ProviderAdapter, ProviderAuth, ProviderRequest } from './types.js';

export const KEY = 'AIza-secret-key-123';
export const auth: ProviderAuth = { kind: 'api_key', apiKey: KEY };
export const BASE = 'https://generativelanguage.googleapis.com';

export function req(over: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    model: 'gemini-4-hydrogen',
    system: 'sys',
    context: '',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    maxTokens: 100,
    prefixHash: 'h',
    taskId: 't',
    ...over,
  };
}

export type Ev = Record<string, unknown>;

export const sse = (events: Ev[]): string =>
  events.map((e) => `event: ${String(e.event_type)}\ndata: ${JSON.stringify(e)}\n\n`).join('');

export const completed = (usage: Ev = {}, status = 'completed'): Ev => ({
  event_type: 'interaction.completed',
  interaction: { id: 'v1', status, usage },
});

export const start = (index: number, step: Ev): Ev => ({ event_type: 'step.start', index, step });
export const delta = (index: number, d: Ev): Ev => ({ event_type: 'step.delta', index, delta: d });
export const stop = (index: number): Ev => ({ event_type: 'step.stop', index });
export const text = (index: number, t: string): Ev[] => [
  start(index, { type: 'model_output' }),
  delta(index, { type: 'text', text: t }),
  stop(index),
];

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const chunk of chunks) c.enqueue(enc.encode(chunk));
      c.close();
    },
  });
}

export const ok = (body: string | string[]): Response =>
  new Response(streamOf(Array.isArray(body) ? body : [body]), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });

export interface Harness {
  adapter: ProviderAdapter;
  calls: { url: string; init: RequestInit; body: Record<string, unknown> }[];
  warn: Mock<(obj: object, msg: string) => void>;
}

/** An adapter over a fake fetch; `calls` records every request. */
export function setup(
  respond: (url: string, init: RequestInit) => Response | Promise<Response>,
  extra: Partial<GeminiInteractionsOptions> = {},
): Harness {
  const calls: { url: string; init: RequestInit; body: Record<string, unknown> }[] = [];
  const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const i = init ?? {};
    const body = typeof i.body === 'string' ? (JSON.parse(i.body) as Record<string, unknown>) : {};
    calls.push({ url: String(url), init: i, body });
    return respond(String(url), i);
  }) as unknown as typeof fetch;
  const warn = vi.fn();
  const adapter = createGeminiInteractionsAdapter({
    baseUrl: BASE,
    fetch: fetchFn,
    logger: { warn },
    idleTimeoutMs: 50,
    ...extra,
  });
  return { adapter, calls, warn };
}

export const errOf = async (p: Promise<unknown>): Promise<Error & { status?: number }> =>
  p.then(
    () => {
      throw new Error('expected rejection');
    },
    (e: Error) => e,
  );
