import { describe, expect, it, vi } from 'vitest';
import { ProviderError } from './adapters/types.js';
import type { ChannelAdapter } from './adapters/types.js';
import { createNotifyHandler } from './notify.js';

const ULID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const logger = { error: vi.fn() };
const send = vi.fn(() => Promise.resolve());
const adapter = { kind: 'sms', render: () => 'x', send } as unknown as ChannelAdapter;
const body = {
  userId: ULID,
  agentId: ULID,
  destination: { kind: 'sms', conversationRef: '+1555', externalUserId: '+1555' },
  items: [{ kind: 'reply', text: 'hi' }],
};

function handler(allowed: boolean) {
  const links = { checkDestination: vi.fn(() => Promise.resolve({ allowed })) };
  return createNotifyHandler({
    adapters: { sms: adapter, email: adapter },
    links: links as never,
    logger: logger as never,
  });
}

describe('notify', () => {
  it('400s invalid bodies', async () => {
    const res = await handler(true)({});
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ code: 'invalid_request', message: 'invalid request' });
  });
  it('403s destinations the user does not own', async () => {
    expect((await handler(false)(body)).status).toBe(403);
    expect(send).not.toHaveBeenCalled();
  });
  it('403s when the sms / email recipient differs from the checked identity', async () => {
    send.mockClear();
    const to = (kind: string, conversationRef: string, externalUserId: string) => ({
      ...body,
      destination: { kind, conversationRef, externalUserId },
    });
    expect((await handler(true)(to('sms', '+1999', '+1555'))).status).toBe(403);
    const evil = JSON.stringify({ address: 'evil@x.io' });
    expect((await handler(true)(to('email', evil, 'ann@x.io'))).status).toBe(403);
    expect((await handler(true)(to('email', 'not json', 'ann@x.io'))).status).toBe(403);
    expect(send).not.toHaveBeenCalled();
    const ok = to('email', JSON.stringify({ address: 'Ann@X.io' }), 'ann@x.io');
    expect((await handler(true)(ok)).status).toBe(200);
  });
  it('200s on success', async () => {
    expect((await handler(true)(body)).status).toBe(200);
  });
  it('maps provider 4xx to 422 and 5xx to 502', async () => {
    send.mockRejectedValueOnce(new ProviderError(400));
    expect((await handler(true)(body)).status).toBe(422);
    send.mockRejectedValueOnce(new ProviderError(503));
    expect((await handler(true)(body)).status).toBe(502);
  });
});
