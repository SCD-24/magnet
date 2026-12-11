import { Code } from '@connectrpc/connect';
import { UPSTREAM_STATUS_HEADER } from '@magnet/runtime-contracts';
import { describe, expect, it, vi } from 'vitest';
import { errOf, req, setup } from './generate.test.helpers.js';

/** What undici throws for `redirect: 'error'` on a 3xx: "fetch failed" whose cause is "unexpected redirect". */
const refusedRedirect = (): TypeError =>
  new TypeError('fetch failed', { cause: new Error('unexpected redirect') });

/** The Anthropic SDK wraps a fetch failure in an APIConnectionError (maxRetries 0 in the gateway). */
const sdkWrapped = (): Error =>
  Object.assign(new Error('Connection error.', { cause: refusedRedirect() }), {
    name: 'APIConnectionError',
  });

/** A provider that answers with a redirect: refused by fetch, so the key header never leaves. */
describe('Generate with a provider redirect that fetch refuses (redirect: error)', () => {
  it.each([
    ['the fetch TypeError the ChatGPT adapter lets through', refusedRedirect],
    ['the APIConnectionError the Anthropic SDK wraps it in', sdkWrapped],
  ])('reports %s as Unavailable, once, without retrying', async (_name, make) => {
    const explicit = req({ provider: 'anthropic', model: 'big' });
    const { handler, sleep, adapters } = setup(vi.fn().mockRejectedValue(make()));
    const err = await errOf(handler(explicit));
    expect(err.code).toBe(Code.Unavailable);
    expect(err.rawMessage).toBe('model provider unavailable (redirect refused)');
    expect(err.metadata.has(UPSTREAM_STATUS_HEADER)).toBe(false);
    expect(sleep).not.toHaveBeenCalled();
    expect(adapters.anthropic.generate).toHaveBeenCalledTimes(1);
  });

  it('still retries a dropped connection that is not a redirect', async () => {
    const dropped = Object.assign(
      new Error('Connection error.', { cause: new TypeError('fetch failed') }),
      {
        name: 'APIConnectionError',
      },
    );
    const explicit = req({ provider: 'anthropic', model: 'big' });
    const { handler, adapters } = setup(vi.fn().mockRejectedValue(dropped));
    const err = await errOf(handler(explicit));
    expect(err.rawMessage).toBe('model provider unavailable (no HTTP status)');
    expect(adapters.anthropic.generate.mock.calls.length).toBeGreaterThan(1);
  });
});
