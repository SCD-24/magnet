import { Code } from '@connectrpc/connect';
import { CONTEXT_TOO_LONG_HEADER, UPSTREAM_STATUS_HEADER } from '@magnet/runtime-contracts';
import { describe, expect, it, vi } from 'vitest';
import { BACKOFF_BASE_MS, MAX_RETRIES } from './generate.js';
import { codeOf, errOf, httpErr, okReply, req, setup } from './generate.test.helpers.js';

/** Transient provider failures (#provider-didnt-respond): retried inside the gateway call. */
describe('Generate retries of transient provider failures', () => {
  it('retries a dropped connection (no HTTP status) with backoff, then succeeds', async () => {
    const dropped = Object.assign(new Error('Connection error.'), { name: 'APIConnectionError' });
    const generate = vi.fn().mockRejectedValueOnce(dropped).mockResolvedValue(okReply);
    const { handler, sleep, adapters } = setup(generate);
    await handler(req());
    expect(adapters.anthropic.generate).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(BACKOFF_BASE_MS);
  });

  it('retries a provider timeout with backoff', async () => {
    const slow = Object.assign(new Error('Request timed out.'), {
      name: 'APIConnectionTimeoutError',
    });
    const { handler, sleep } = setup(vi.fn().mockRejectedValue(slow));
    expect(await codeOf(handler(req({ provider: 'anthropic', model: 'big' })))).toBe(
      Code.Unavailable,
    );
    expect(sleep.mock.calls.map((c) => c as unknown[])).toEqual(
      Array.from({ length: MAX_RETRIES }, (_, i) => [BACKOFF_BASE_MS * 2 ** i]),
    );
  });

  it('waits for the provider Retry-After when it is longer than the backoff', async () => {
    const limited = Object.assign(new Error('x'), {
      status: 429,
      headers: new Headers({ 'retry-after': '12' }),
    });
    const generate = vi.fn().mockRejectedValueOnce(limited).mockResolvedValue(okReply);
    const { handler, sleep } = setup(generate);
    await handler(req());
    expect(sleep).toHaveBeenCalledWith(12_000);
  });

  it('caps an absurd Retry-After', async () => {
    const limited = Object.assign(new Error('x'), {
      status: 429,
      headers: new Headers({ 'retry-after': '3600' }),
    });
    const generate = vi.fn().mockRejectedValueOnce(limited).mockResolvedValue(okReply);
    const { handler, sleep } = setup(generate);
    await handler(req());
    expect(sleep).toHaveBeenCalledWith(20_000);
  });

  it('waits at least seven seconds in total before giving up on an overloaded provider', async () => {
    const { handler, sleep } = setup(vi.fn().mockRejectedValue(httpErr(529)));
    expect(await codeOf(handler(req({ provider: 'anthropic', model: 'big' })))).toBe(
      Code.Unavailable,
    );
    const waited = sleep.mock.calls.reduce((sum, c) => sum + Number((c as unknown[])[0]), 0);
    expect(waited).toBeGreaterThanOrEqual(7000);
  });

  it('names the upstream status in the Unavailable and ResourceExhausted messages', async () => {
    const explicit = req({ provider: 'anthropic', model: 'big' });
    const down = await errOf(setup(vi.fn().mockRejectedValue(httpErr(529))).handler(explicit));
    expect(down.rawMessage).toBe('model provider unavailable (HTTP 529)');
    const limited = await errOf(setup(vi.fn().mockRejectedValue(httpErr(429))).handler(explicit));
    expect(limited.rawMessage).toBe('model provider rate limited (HTTP 429)');
    const dropped = Object.assign(new Error('x'), { name: 'APIConnectionError' });
    const noStatus = await errOf(setup(vi.fn().mockRejectedValue(dropped)).handler(explicit));
    expect(noStatus.rawMessage).toBe('model provider unavailable (no HTTP status)');
  });

  it.each([
    [529, Code.Unavailable],
    [500, Code.Unavailable],
    [429, Code.ResourceExhausted],
    [401, Code.Unauthenticated],
    [403, Code.Unauthenticated],
    [400, Code.InvalidArgument],
  ])('puts the provider status %i in the error metadata as a number', async (status, code) => {
    const explicit = req({ provider: 'anthropic', model: 'big' });
    const err = await errOf(setup(vi.fn().mockRejectedValue(httpErr(status))).handler(explicit));
    expect(err.code).toBe(code);
    expect(err.metadata.get(UPSTREAM_STATUS_HEADER)).toBe(String(status));
  });

  it('sets no status metadata when the provider never answered', async () => {
    const dropped = Object.assign(new Error('x'), { name: 'APIConnectionError' });
    const explicit = req({ provider: 'anthropic', model: 'big' });
    const err = await errOf(setup(vi.fn().mockRejectedValue(dropped)).handler(explicit));
    expect(err.metadata.has(UPSTREAM_STATUS_HEADER)).toBe(false);
  });

  it.each([
    [413, new Error('x')],
    [400, Object.assign(new Error('prompt is too long: 250000 tokens > 200000 maximum'))],
    [400, Object.assign(new Error('x'), { code: 'context_length_exceeded' })],
    [422, new Error("This model's maximum context length is 128000 tokens")],
  ])('flags a provider %i refusal for a prompt past the context window', async (status, base) => {
    const explicit = req({ provider: 'anthropic', model: 'big' });
    const failure = Object.assign(base, { status });
    const { handler, sleep } = setup(vi.fn().mockRejectedValue(failure));
    const err = await errOf(handler(explicit));
    expect(err.code).toBe(Code.InvalidArgument);
    expect(err.metadata.get(CONTEXT_TOO_LONG_HEADER)).toBe('1');
    // Fixed message: nothing of the provider's text is copied.
    expect(err.rawMessage).toBe(
      'model provider rejected the request (HTTP ' + String(status) + ')',
    );
    expect(sleep).not.toHaveBeenCalled();
  });

  it.each([400, 422, 429, 500])(
    'does not flag a provider %i that does not name the context',
    async (status) => {
      const explicit = req({ provider: 'anthropic', model: 'big' });
      const failure = Object.assign(new Error('invalid tool schema'), { status });
      const err = await errOf(setup(vi.fn().mockRejectedValue(failure)).handler(explicit));
      expect(err.metadata.has(CONTEXT_TOO_LONG_HEADER)).toBe(false);
    },
  );

  it.each([400, 413, 422])(
    'reports a provider %i as a rejected request (InvalidArgument), not an outage',
    async (status) => {
      const explicit = req({ provider: 'anthropic', model: 'big' });
      const { handler, sleep, adapters } = setup(vi.fn().mockRejectedValue(httpErr(status)));
      const err = await errOf(handler(explicit));
      expect(err.code).toBe(Code.InvalidArgument);
      expect(err.rawMessage).toBe(
        'model provider rejected the request (HTTP ' + String(status) + ')',
      );
      expect(sleep).not.toHaveBeenCalled();
      expect(adapters.anthropic.generate).toHaveBeenCalledTimes(1);
    },
  );
});
