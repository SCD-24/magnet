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

function handler(allowed: boolean, webAppUrl?: string) {
  const links = { checkDestination: vi.fn(() => Promise.resolve({ allowed })) };
  return createNotifyHandler({
    adapters: { sms: adapter, email: adapter },
    links: links as never,
    logger: logger as never,
    ...(webAppUrl === undefined ? {} : { webAppUrl }),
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

describe('approval web links', () => {
  const render = vi.fn((items: unknown) => items);
  const linkAdapter = { kind: 'sms', render, send } as unknown as ChannelAdapter;
  const approval = { approvalId: 'AP1', riskClass: 'spend', summary: 's', expiresAt: 'x' };
  const run = async (items: unknown[], webAppUrl?: string) => {
    render.mockClear();
    const links = { checkDestination: vi.fn(() => Promise.resolve({ allowed: true })) };
    const h = createNotifyHandler({
      adapters: { sms: linkAdapter },
      links: links as never,
      logger: logger as never,
      ...(webAppUrl === undefined ? {} : { webAppUrl }),
    });
    const res = await h({ ...body, items });
    return { res, rendered: render.mock.calls[0]?.[0] as { approval?: Record<string, unknown> }[] };
  };

  it('builds the link from WEB_APP_URL for a web-only approval', async () => {
    const { res, rendered } = await run(
      [{ kind: 'approval', text: 't', approval: { ...approval, webOnly: true, code: '1234' } }],
      'https://app.example/',
    );
    expect(res.status).toBe(200);
    expect(rendered[0]?.approval).toMatchObject({ webLink: 'https://app.example/?approval=AP1' });
    expect(rendered[0]?.approval?.['code']).toBeUndefined();
    expect(rendered[0]?.approval).not.toHaveProperty('webOnly');
  });

  it('never takes a link from the caller', async () => {
    const forged = 'https://attacker.example/login';
    const items = [
      { kind: 'approval', text: 't', approval: { ...approval, code: 'c', webLink: forged } },
      { kind: 'approval', text: 't', approval: { ...approval, webOnly: true, webLink: forged } },
    ];
    for (const web of [undefined, 'https://app.example']) {
      const { res, rendered } = await run(items, web);
      expect(res.status).toBe(200);
      expect(JSON.stringify(rendered)).not.toContain('attacker.example');
    }
    const { rendered } = await run(items, 'https://app.example');
    expect(rendered[0]?.approval).not.toHaveProperty('webLink');
    expect(rendered[1]?.approval?.['webLink']).toBe('https://app.example/?approval=AP1');
  });

  it('encodes the approval id and drops the card when WEB_APP_URL is unset', async () => {
    const odd = { ...approval, approvalId: 'a/b?c=d#e', webOnly: true };
    const set = await run([{ kind: 'approval', text: 't', approval: odd }], 'https://w');
    expect(set.rendered[0]?.approval?.['webLink']).toBe('https://w/?approval=a%2Fb%3Fc%3Dd%23e');
    const unset = await run([{ kind: 'approval', text: 't', approval: odd }]);
    expect(unset.rendered).toEqual([{ kind: 'approval', text: 't' }]);
  });
});
