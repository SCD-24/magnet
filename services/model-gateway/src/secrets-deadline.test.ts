import { Code } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VAULT_WRITE_BUDGET_MS } from './secrets.js';
import { VAULT_TIMEOUT_MS } from './vault.js';
import {
  credPath,
  codeOf,
  del,
  hostPath,
  logsOf,
  platform,
  put,
  putRoutes,
  route,
  setup,
} from './secrets.test.helpers.js';

/** The deadline platform-api puts on a gateway write (SECRET_WRITE_TIMEOUT_MS there). */
const CALLER_DEADLINE_MS = 10_000;
const realTimeout = AbortSignal.timeout.bind(AbortSignal);

/** Make the write budget a signal the test fires; any other timeout stays real. */
function controlBudget(): AbortController {
  const budget = new AbortController();
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) =>
    ms === VAULT_WRITE_BUDGET_MS ? budget.signal : realTimeout(ms),
  );
  return budget;
}

const withSignal = (signal: AbortSignal) => ({ ...platform, signal }) as HandlerContext;

afterEach(() => vi.restoreAllMocks());

describe('UserSecrets write deadline', () => {
  it('keeps the budget of one write under the caller deadline', () => {
    expect(VAULT_WRITE_BUDGET_MS).toBeLessThan(CALLER_DEADLINE_MS);
  });

  it('stops the Vault calls of a PutSecret whose budget runs out and answers DeadlineExceeded', async () => {
    const budget = controlBudget();
    // The budget runs out after the credential is written, before the host index is.
    const { kv, fetchFn, logger, impl } = setup((url, init) => {
      if (init.method === 'POST' && url.includes('/creds/')) queueMicrotask(() => budget.abort());
    });
    expect(await codeOf(impl.putSecret(put({ generation: 5n }), platform))).toBe(
      Code.DeadlineExceeded,
    );
    expect(kv.has(hostPath('api.example.com'))).toBe(false);
    const callsAtTimeout = fetchFn.mock.calls.length;
    await Promise.resolve();
    expect(fetchFn.mock.calls.length).toBe(callsAtTimeout);
    expect(logsOf(logger)).not.toContain('fake-secret-value');
  });

  it('stops a write whose caller deadline has passed before any Vault call', async () => {
    const { kv, fetchFn, impl } = setup();
    const gone = new AbortController();
    gone.abort();
    expect(await codeOf(impl.putSecret(put(), withSignal(gone.signal)))).toBe(
      Code.DeadlineExceeded,
    );
    expect(kv.size).toBe(0);
    expect(fetchFn.mock.calls.every(([, init]) => init.signal?.aborted)).toBe(true);
  });

  it('answers DeadlineExceeded to a DeleteSecret and a PutHostRoutes whose signal fired', async () => {
    const { impl } = setup();
    const gone = new AbortController();
    gone.abort();
    expect(await codeOf(impl.deleteSecret(del('github'), withSignal(gone.signal)))).toBe(
      Code.DeadlineExceeded,
    );
    const routes = putRoutes({ routes: [route()] });
    expect(await codeOf(impl.putHostRoutes(routes, withSignal(gone.signal)))).toBe(
      Code.DeadlineExceeded,
    );
  });

  it('still answers Unavailable to a Vault failure that is not a deadline', async () => {
    const { impl } = setup(() => {
      throw new Error('vault down');
    });
    expect(await codeOf(impl.putSecret(put(), platform))).toBe(Code.Unavailable);
  });

  it('answers Unavailable, with the credential already written, when one call passes its own 5 s limit inside the budget', async () => {
    // The per-call deadline of the host index write fires; the 8 s budget has not. platform-api sees
    // `unavailable` and must still clean up, because the credential is in Vault (#121, M1).
    const perCall = new AbortController();
    const budget = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      if (ms === VAULT_TIMEOUT_MS) return perCall.signal;
      return ms === VAULT_WRITE_BUDGET_MS ? budget.signal : realTimeout(ms);
    });
    const { kv, impl } = setup((url, init) => {
      if (init.method === 'POST' && url.includes('/hosts/')) perCall.abort();
    });
    expect(await codeOf(impl.putSecret(put({ generation: 5n }), platform))).toBe(Code.Unavailable);
    expect(budget.signal.aborted).toBe(false);
    expect(kv.has(credPath('github'))).toBe(true);
    expect(kv.has(hostPath('api.example.com'))).toBe(false);
  });

  it('gives each write its own budget', async () => {
    const { kv, impl } = setup();
    await impl.putSecret(put({ generation: 7n }), platform);
    expect(kv.has(credPath('github'))).toBe(true);
    const spy = vi.spyOn(AbortSignal, 'timeout');
    await impl.putHostRoutes(putRoutes({ generation: 8n }), platform);
    expect(spy).toHaveBeenCalledWith(VAULT_WRITE_BUDGET_MS);
  });
});
