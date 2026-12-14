import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createSmsAdapter, splitSms } from './sms.js';

const TOKEN = 'tw-token';
const SEGMENT = 1600;
const fetchFn = vi.fn(() => Promise.resolve({ ok: true }));
const adapter = createSmsAdapter({
  authToken: TOKEN,
  accountSid: 'AC1',
  from: '+15550000000',
  publicBaseUrl: 'https://gw.test',
  fetchFn: fetchFn as unknown as typeof fetch,
});
const path = '/channels/sms/webhook';

function signed(params: Record<string, string>, forge = false) {
  const data =
    `https://gw.test${path}` +
    Object.keys(params)
      .sort()
      .map((k) => k + params[k])
      .join('');
  const sig = forge ? 'forged' : createHmac('sha1', TOKEN).update(data).digest('base64');
  return {
    req: {
      url: path,
      headers: { 'x-twilio-signature': sig, 'content-type': 'application/x-www-form-urlencoded' },
    },
    raw: Buffer.from(new URLSearchParams(params).toString()),
  };
}

describe('sms', () => {
  it('verifies signatures', () => {
    const ok = signed({ From: '+15551234567', Body: 'hi' });
    expect(adapter.verify(ok.req, ok.raw)).toBe(true);
    const bad = signed({ From: '+15551234567', Body: 'hi' }, true);
    expect(adapter.verify(bad.req, bad.raw)).toBe(false);
  });

  it('parses messages, commands and rejects bad numbers', () => {
    const msg = signed({ From: '+15551234567', Body: ' hello ' });
    expect(adapter.parse(msg.req, msg.raw)).toMatchObject({
      type: 'message',
      text: 'hello',
      conversationKey: '+15551234567',
    });
    const yes = signed({ From: '+15551234567', Body: 'yes ab12' });
    expect(adapter.parse(yes.req, yes.raw)).toMatchObject({
      type: 'approval',
      approve: true,
      code: 'ab12',
    });
    const no = signed({ From: '+15551234567', Body: 'NO ab12' });
    expect(adapter.parse(no.req, no.raw)).toMatchObject({ approve: false });
    const bad = signed({ From: 'nope', Body: 'x' });
    expect(adapter.parse(bad.req, bad.raw)).toBeNull();
  });

  it('splits long messages and posts each via Twilio', async () => {
    expect(splitSms('a'.repeat(SEGMENT + 1))).toHaveLength(2);
    const dest = {
      kind: 'sms' as const,
      conversationRef: '+15551234567',
      externalUserId: '+15551234567',
    };
    await adapter.send(dest, 'a'.repeat(SEGMENT + 1));
    expect(fetchFn).toHaveBeenCalledTimes(2);
    const call = fetchFn.mock.calls[0] as unknown as [string, { headers: Record<string, string> }];
    expect(call[0]).toBe('https://api.twilio.com/2010-04-01/Accounts/AC1/Messages.json');
    expect(call[1].headers.authorization).toMatch(/^Basic /);
  });

  it('never splits surrogate pairs and keeps chunks within 1600 UTF-16 units', () => {
    const emoji = '😀';
    const chunks = splitSms(emoji.repeat(SEGMENT));
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(SEGMENT);
      expect(Array.from(chunk).every((c) => c === emoji)).toBe(true);
    }
    expect(chunks.join('')).toBe(emoji.repeat(SEGMENT));
  });

  it('renders approval instructions', () => {
    const approval = { approvalId: 'A', riskClass: 'r', summary: 's', expiresAt: 'x', code: 'C1' };
    expect(adapter.render([{ kind: 'approval', text: 't', approval }])).toContain('YES C1');
  });

  it('drops replayed MessageSid webhooks', () => {
    const raw = Buffer.from(
      new URLSearchParams({ From: '+15551234567', Body: 'YES C1', MessageSid: 'SM123' }).toString(),
    );
    const req = { headers: { 'content-type': 'application/x-www-form-urlencoded' } };
    expect(adapter.parse(req, raw)).toMatchObject({ type: 'approval', approve: true, code: 'C1' });
    expect(adapter.parse(req, raw)).toBeNull();
  });
});
