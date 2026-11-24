import { Code } from '@connectrpc/connect';
import { describe, expect, it, vi } from 'vitest';
import { BACKOFF_BASE_MS, MAX_RETRIES } from './generate.js';
import { MAX_STALL_RETRIES } from './call-provider.js';
import { codeOf, httpErr, okReply, req, setup } from './generate.test.helpers.js';
import { StreamStalledError } from './providers/stream-idle.js';

/** A stalled provider stream (#844 item 4): retried a bounded number of times inside the call. */
describe('Generate retries of a stalled provider stream', () => {
  const explicit = () => req({ provider: 'anthropic', model: 'big' });

  it('retries a stalled stream once, then succeeds', async () => {
    const generate = vi
      .fn()
      .mockRejectedValueOnce(new StreamStalledError())
      .mockResolvedValue(okReply);
    const { handler, sleep, adapters } = setup(generate);
    await handler(explicit());
    expect(adapters.anthropic.generate).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(BACKOFF_BASE_MS);
  });

  it('gives up as Unavailable after MAX_STALL_RETRIES stalls', async () => {
    const { handler, adapters } = setup(vi.fn().mockRejectedValue(new StreamStalledError()));
    expect(await codeOf(handler(explicit()))).toBe(Code.Unavailable);
    expect(adapters.anthropic.generate).toHaveBeenCalledTimes(1 + MAX_STALL_RETRIES);
  });

  it('keeps the stall budget apart from the 429/5xx budget', async () => {
    const generate = vi
      .fn()
      .mockRejectedValueOnce(new StreamStalledError())
      .mockRejectedValue(httpErr(529));
    const { handler, adapters } = setup(generate);
    expect(await codeOf(handler(explicit()))).toBe(Code.Unavailable);
    expect(adapters.anthropic.generate).toHaveBeenCalledTimes(1 + MAX_STALL_RETRIES + MAX_RETRIES);
  });

  it.each([400, 401, 403])(
    'does not turn a provider %i after a stall into more retries',
    async (s) => {
      const generate = vi
        .fn()
        .mockRejectedValueOnce(new StreamStalledError())
        .mockRejectedValue(httpErr(s));
      const { handler, adapters } = setup(generate);
      await codeOf(handler(explicit()));
      // One stall retry, then the usual handling: 400 never retried, 401 recovered once, 403 never.
      const expected = s === 401 ? 3 : 2;
      expect(adapters.anthropic.generate).toHaveBeenCalledTimes(expected);
    },
  );
});
