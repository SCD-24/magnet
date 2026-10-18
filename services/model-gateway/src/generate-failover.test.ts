import { Code } from '@connectrpc/connect';
import { TaskClass } from '@magnet/guard-proto';
import { describe, expect, it, vi } from 'vitest';
import { MAX_RETRIES } from './generate.js';
import {
  ID,
  allKeys,
  apiKey,
  codeOf,
  errOf,
  httpErr,
  okReply,
  req,
  setup,
} from './generate.test.helpers.js';

const replyFor = (text: string) => ({ ...okReply, content: [{ type: 'text' as const, text }] });

describe('Generate class-default failover', () => {
  it('fails over to the next connected provider on Unavailable and reports fallback_from', async () => {
    const { handler, adapters, lines, sleep } = setup(vi.fn(async () => okReply));
    adapters.anthropic.generate.mockRejectedValue(httpErr(503));
    adapters.openai.generate.mockResolvedValue(replyFor('from openai'));
    const res = await handler(req());
    expect([res.provider, res.model, res.text]).toEqual(['openai', 'gpt-5', 'from openai']);
    expect(res.fallbackFrom).toBe('anthropic:big');
    expect(adapters.anthropic.generate).toHaveBeenCalledTimes(MAX_RETRIES + 1);
    expect(adapters.openai.generate).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledTimes(MAX_RETRIES);
    const warn = lines.map((l) => JSON.parse(l) as { o: Record<string, unknown>; m: string });
    expect(
      warn.some((l) => l.o.fallbackTo === 'openai:gpt-5' && l.o.provider === 'anthropic'),
    ).toBe(true);
    expect(lines.join('')).not.toMatch(/secret prompt|sk-ant|sk-openai/);
  });

  it('leaves fallback_from empty when the first candidate serves', async () => {
    const { handler, adapters } = setup(vi.fn(async () => okReply));
    const res = await handler(req());
    expect([res.provider, res.fallbackFrom]).toEqual(['anthropic', '']);
    expect(adapters.openai.generate).not.toHaveBeenCalled();
  });

  it('does not fail over when only one candidate is connected', async () => {
    const creds = { [`${ID}/anthropic`]: apiKey() };
    const { handler, adapters } = setup(vi.fn().mockRejectedValue(httpErr(503)), creds);
    expect(await codeOf(handler(req()))).toBe(Code.Unavailable);
    expect(adapters.openai.generate).not.toHaveBeenCalled();
  });

  it.each([401, 403])('does not fail over for a rejected credential (%i)', async (status) => {
    const { handler, adapters } = setup(vi.fn(async () => okReply));
    adapters.anthropic.generate.mockRejectedValue(httpErr(status));
    expect(await codeOf(handler(req()))).toBe(Code.Unauthenticated);
    expect(adapters.openai.generate).not.toHaveBeenCalled();
  });

  it('does not fail over on a rate limit (ResourceExhausted)', async () => {
    const { handler, adapters } = setup(vi.fn(async () => okReply));
    adapters.anthropic.generate.mockRejectedValue(httpErr(429));
    expect(await codeOf(handler(req()))).toBe(Code.ResourceExhausted);
    expect(adapters.openai.generate).not.toHaveBeenCalled();
  });

  it('does not fail over on InvalidArgument', async () => {
    const { handler, adapters } = setup(vi.fn(async () => okReply));
    expect(await codeOf(handler(req({ messages: [] })))).toBe(Code.InvalidArgument);
    expect(adapters.anthropic.generate).not.toHaveBeenCalled();
    expect(adapters.openai.generate).not.toHaveBeenCalled();
  });

  it('does not fail over for an explicit provider/model pair', async () => {
    const { handler, adapters } = setup(vi.fn(async () => okReply));
    adapters.anthropic.generate.mockRejectedValue(httpErr(503));
    const err = await errOf(handler(req({ provider: 'anthropic', model: 'big' })));
    expect(err.code).toBe(Code.Unavailable);
    expect(adapters.openai.generate).not.toHaveBeenCalled();
  });

  it('does not fail over for a PermissionDenied explicit model', async () => {
    const { handler, adapters } = setup(vi.fn(async () => okReply));
    expect(await codeOf(handler(req({ provider: 'openai', model: 'gpt-evil' })))).toBe(
      Code.PermissionDenied,
    );
    expect(adapters.anthropic.generate).not.toHaveBeenCalled();
  });

  it('tries at most two candidates and surfaces the second error', async () => {
    const { handler, adapters } = setup(vi.fn(async () => okReply));
    adapters.anthropic.generate.mockRejectedValue(httpErr(500));
    adapters.openai.generate.mockRejectedValue(httpErr(502));
    expect(await codeOf(handler(req()))).toBe(Code.Unavailable);
    expect(adapters.anthropic.generate).toHaveBeenCalledTimes(MAX_RETRIES + 1);
    expect(adapters.openai.generate).toHaveBeenCalledTimes(MAX_RETRIES + 1);
    expect(adapters.openrouter.generate).not.toHaveBeenCalled();
  });

  it('skips an unconnected first provider without counting it as a failover', async () => {
    const creds = { ...allKeys() };
    delete creds[`${ID}/anthropic`];
    const { handler } = setup(
      vi.fn(async () => okReply),
      creds,
    );
    const res = await handler(req({ taskClass: TaskClass.COORDINATOR }));
    expect([res.provider, res.fallbackFrom]).toEqual(['openai', '']);
  });
});
