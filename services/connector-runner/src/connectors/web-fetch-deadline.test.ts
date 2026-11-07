import { afterEach, describe, expect, it, vi } from 'vitest';
import { EgressAbortedError, EgressTimeoutError } from '../egress-client.js';
import type { EgressInit, EgressResponse } from '../egress-client.js';
import type { ConnectorInput } from '../executor.js';
import { CALLER_MARGIN_MS, createWebFetchConnector, resolveTotalTimeoutMs } from './web-fetch.js';

const URL_ = 'https://example.test/docs/page?a=1';
const PROXY_MS = 100;
const BUDGET_MS = 3000; // an explicit total at or above the proxy + margin floor
const DEFAULT_PROXY_MS = 20_000;
const LONG_PROXY_MS = 40_000;
const CLIENT_DEFAULT_IDLE_MS = 30_000;
const STATUS_GATEWAY_TIMEOUT = 504;

interface Call {
  url: string;
  init?: EgressInit;
}

function inputWith(egressFetch: ConnectorInput['egressFetch'], url: string = URL_): ConnectorInput {
  return {
    toolRef: 'web_fetch@1:fetch',
    action: 'fetch',
    arguments: { url },
    rawArguments: new Uint8Array(),
    requestBody: new Uint8Array(),
    method: 'GET',
    destination: url,
    credentialHandle: '',
    executionToken: 'tok',
    egressFetch,
  };
}

/**
 * Fake egressFetch that behaves like the real client's idle timer (`init.timeoutMs`, else its 30 s
 * default) and, when `answerAtMs` is given, answers with the proxy's 504 upstream_timeout then.
 */
function idleTimerFetch(calls: Call[], answerAtMs?: number): ConnectorInput['egressFetch'] {
  return (url, init) => {
    calls.push({ url, init });
    return new Promise<EgressResponse>((resolve, reject) => {
      const idle = setTimeout(() => {
        reject(new EgressTimeoutError());
      }, init?.timeoutMs ?? CLIENT_DEFAULT_IDLE_MS);
      init?.signal?.addEventListener('abort', () => {
        clearTimeout(idle);
        reject(new EgressAbortedError());
      });
      if (answerAtMs === undefined) return;
      setTimeout(() => {
        clearTimeout(idle);
        resolve({
          status: STATUS_GATEWAY_TIMEOUT,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from('{"reason":"upstream_timeout"}'),
        });
      }, answerAtMs);
    });
  };
}

/** Runs a fetch that rejects with `error` after `afterMs` and returns the result. */
async function abortedAfter(afterMs: number, proxyTimeoutMs?: number): Promise<unknown> {
  vi.useFakeTimers();
  const input = inputWith(
    () =>
      new Promise<EgressResponse>((_, reject) => {
        setTimeout(() => {
          reject(new EgressAbortedError());
        }, afterMs);
      }),
  );
  const pending = Promise.resolve(createWebFetchConnector({ proxyTimeoutMs }).execute(input));
  await vi.advanceTimersByTimeAsync(afterMs);
  return pending;
}

/** Runs a never-answering fetch and returns how long (fake ms) until the caller aborted it. */
async function abortAfter(options: Parameters<typeof createWebFetchConnector>[0]): Promise<{
  result: unknown;
  at: number;
}> {
  vi.useFakeTimers();
  const calls: Call[] = [];
  const input = inputWith((url, init) => {
    calls.push({ url, init });
    return new Promise<EgressResponse>(() => undefined);
  });
  const pending = Promise.resolve(createWebFetchConnector(options).execute(input));
  const start = Date.now();
  let at = -1;
  const watch = pending.then(() => {
    at = Date.now() - start;
  });
  await vi.advanceTimersByTimeAsync(DEFAULT_PROXY_MS * 2);
  await watch;
  return { result: await pending, at };
}

describe('web_fetch total deadline', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns {error: timeout} and aborts a stalled body within the total budget', async () => {
    vi.useFakeTimers();
    const calls: Call[] = [];
    const input = inputWith((url, init) => {
      calls.push({ url, init });
      return new Promise<EgressResponse>(() => undefined);
    });
    const pending = Promise.resolve(
      createWebFetchConnector({ proxyTimeoutMs: PROXY_MS, totalTimeoutMs: BUDGET_MS }).execute(
        input,
      ),
    );
    await vi.advanceTimersByTimeAsync(BUDGET_MS - 1);
    expect(calls[0]?.init?.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({ error: 'timeout' });
    expect(calls[0]?.init?.signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('hands the caller deadline to egressFetch so its idle timer cannot beat the proxy', async () => {
    vi.useFakeTimers();
    const calls: Call[] = [];
    const input = inputWith(idleTimerFetch(calls, 35_000));
    const pending = Promise.resolve(
      createWebFetchConnector({ proxyTimeoutMs: LONG_PROXY_MS }).execute(input),
    );
    expect(calls[0]?.init?.timeoutMs).toBe(LONG_PROXY_MS + CALLER_MARGIN_MS);
    await vi.advanceTimersByTimeAsync(CLIENT_DEFAULT_IDLE_MS);
    expect(calls[0]?.init?.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pending).toEqual({ error: 'upstream_timeout' });
  });

  it('passes an explicit totalTimeoutMs as the egressFetch timeoutMs', async () => {
    vi.useFakeTimers();
    const calls: Call[] = [];
    const input = inputWith(idleTimerFetch(calls, 10));
    const pending = Promise.resolve(
      createWebFetchConnector({ proxyTimeoutMs: PROXY_MS, totalTimeoutMs: BUDGET_MS }).execute(
        input,
      ),
    );
    await vi.advanceTimersByTimeAsync(10);
    await pending;
    expect(calls[0]?.init?.timeoutMs).toBe(BUDGET_MS);
  });

  it('reports an abort after the proxy budget as upstream_timeout', async () => {
    expect(await abortedAfter(PROXY_MS, PROXY_MS)).toEqual({ error: 'upstream_timeout' });
  });

  it('reports an immediate abort as upstream_aborted', async () => {
    expect(await abortedAfter(0, PROXY_MS)).toEqual({ error: 'upstream_aborted' });
    expect(await abortedAfter(PROXY_MS / 4, PROXY_MS)).toEqual({ error: 'upstream_aborted' });
  });

  it('aborts the default connector at proxy budget + margin, not at the proxy budget', async () => {
    const { result, at } = await abortAfter({});
    expect(result).toEqual({ error: 'timeout' });
    expect(at).toBe(DEFAULT_PROXY_MS + CALLER_MARGIN_MS);
  });

  it('raises an explicit totalTimeoutMs that is equal to the proxy budget', async () => {
    const { at } = await abortAfter({ proxyTimeoutMs: PROXY_MS, totalTimeoutMs: PROXY_MS });
    expect(at).toBe(PROXY_MS + CALLER_MARGIN_MS);
  });

  it('raises an explicit totalTimeoutMs just above the proxy budget to the floor', async () => {
    const { at } = await abortAfter({ proxyTimeoutMs: PROXY_MS, totalTimeoutMs: PROXY_MS + 1 });
    expect(at).toBe(PROXY_MS + CALLER_MARGIN_MS);
  });

  it('raises an explicit totalTimeoutMs that is below the proxy budget', async () => {
    const { at } = await abortAfter({ proxyTimeoutMs: PROXY_MS, totalTimeoutMs: 10 });
    expect(at).toBe(PROXY_MS + CALLER_MARGIN_MS);
  });
});

describe('resolveTotalTimeoutMs', () => {
  it('defaults to proxy + margin', () => {
    expect(resolveTotalTimeoutMs(PROXY_MS)).toBe(PROXY_MS + CALLER_MARGIN_MS);
  });

  it('keeps an explicit value at or above the proxy + margin floor', () => {
    expect(resolveTotalTimeoutMs(PROXY_MS, PROXY_MS + CALLER_MARGIN_MS)).toBe(
      PROXY_MS + CALLER_MARGIN_MS,
    );
    expect(resolveTotalTimeoutMs(PROXY_MS, BUDGET_MS)).toBe(BUDGET_MS);
  });

  it('raises a value below proxy + margin to the floor', () => {
    expect(resolveTotalTimeoutMs(PROXY_MS, PROXY_MS + 1)).toBe(PROXY_MS + CALLER_MARGIN_MS);
    expect(resolveTotalTimeoutMs(PROXY_MS, PROXY_MS)).toBe(PROXY_MS + CALLER_MARGIN_MS);
    expect(resolveTotalTimeoutMs(PROXY_MS, 1)).toBe(PROXY_MS + CALLER_MARGIN_MS);
  });
});
