import { Code } from '@connectrpc/connect';
import { describe, expect, it, vi } from 'vitest';
import type { ProviderRequest } from './providers/types.js';
import { codeOf, httpErr, lastRequest, okReply, req, setup } from './generate.test.helpers.js';

/** What an SDK throws when its stream is aborted: no HTTP status. */
const userAbort = (): Error =>
  Object.assign(new Error('Request was aborted.'), { name: 'APIUserAbortError' });

/** A caller cancel (#880, follow-up of #847): the RPC's signal reaches the provider call. */
describe('Generate cancel (ctx.signal)', () => {
  it('hands the RPC signal to the provider request', async () => {
    const generate = vi.fn().mockResolvedValue(okReply);
    const { handler, adapters } = setup(generate);
    const ctl = new AbortController();
    await handler(req(), { signal: ctl.signal });
    expect(lastRequest(adapters.anthropic.generate).signal).toBe(ctl.signal);
  });

  it('ends a call aborted mid-stream as Canceled: no retry, no failover, no failure log', async () => {
    const ctl = new AbortController();
    const generate = vi.fn(async (_auth: unknown, r: ProviderRequest) => {
      // The adapter aborts its upstream stream on the signal; the SDK then rejects without a status.
      ctl.abort();
      expect(r.signal?.aborted).toBe(true);
      throw userAbort();
    });
    const { handler, adapters, sleep, lines } = setup(generate);
    expect(await codeOf(handler(req(), { signal: ctl.signal }))).toBe(Code.Canceled);
    expect(adapters.anthropic.generate).toHaveBeenCalledTimes(1);
    expect(adapters.openai.generate).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
    expect(lines.join('\n')).not.toContain('model provider call failed');
  });

  it('makes no provider call when the signal has already fired', async () => {
    const generate = vi.fn().mockResolvedValue(okReply);
    const { handler, adapters } = setup(generate);
    const ctl = new AbortController();
    ctl.abort();
    expect(await codeOf(handler(req(), { signal: ctl.signal }))).toBe(Code.Canceled);
    for (const a of Object.values(adapters)) expect(a.generate).not.toHaveBeenCalled();
  });

  it('stops retrying when the cancel arrives during a backoff', async () => {
    const ctl = new AbortController();
    const { handler, adapters, sleep } = setup(vi.fn().mockRejectedValue(httpErr(529)));
    sleep.mockImplementation(async () => void ctl.abort());
    expect(await codeOf(handler(req(), { signal: ctl.signal }))).toBe(Code.Canceled);
    expect(adapters.anthropic.generate).toHaveBeenCalledTimes(1);
    expect(adapters.openai.generate).not.toHaveBeenCalled();
  });
});
