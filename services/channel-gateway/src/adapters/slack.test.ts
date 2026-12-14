import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { ProviderError, WebhookRejected } from './types.js';
import { createSlackAdapter, normaliseSlackText } from './slack.js';

const NOW_MS = 1_700_000_000_000;
const NOW_S = NOW_MS / 1000;
const STALE_S = 400;
const SECRET = 'secret';
const fetchFn = vi.fn();
const adapter = createSlackAdapter({
  signingSecret: SECRET,
  botToken: 'xoxb',
  fetchFn: fetchFn as unknown as typeof fetch,
  now: () => NOW_MS,
});

function signed(body: string, ts = NOW_S, contentType = 'application/json') {
  const sig = `v0=${createHmac('sha256', SECRET)
    .update(`v0:${String(ts)}:${body}`)
    .digest('hex')}`;
  return {
    headers: {
      'x-slack-request-timestamp': String(ts),
      'x-slack-signature': sig,
      'content-type': contentType,
    },
  };
}

describe('slack verify', () => {
  it('accepts a valid signature', () => {
    expect(adapter.verify(signed('{}'), Buffer.from('{}'))).toBe(true);
  });
  it('rejects tampered bodies and stale timestamps', () => {
    expect(adapter.verify(signed('{}'), Buffer.from('{"a":1}'))).toBe(false);
    expect(adapter.verify(signed('{}', NOW_S - STALE_S), Buffer.from('{}'))).toBe(false);
  });
});

describe('slack parse', () => {
  it('normalises markup', () => {
    expect(normaliseSlackText('<@U123> see <https://a.b|site> and <https://c.d>')).toBe(
      'see site and https://c.d',
    );
  });
  it('answers url_verification', () => {
    const raw = Buffer.from(JSON.stringify({ type: 'url_verification', challenge: 'abc' }));
    expect(adapter.parse(signed(''), raw)).toEqual({
      type: 'challenge',
      body: { challenge: 'abc' },
    });
  });
  it('parses DMs and ignores bots', () => {
    const event = {
      type: 'message',
      channel_type: 'im',
      user: 'U1',
      channel: 'D1',
      ts: '1.1',
      text: 'hi',
    };
    const mk = (e: object) =>
      Buffer.from(JSON.stringify({ type: 'event_callback', team_id: 'T1', event: e }));
    expect(adapter.parse(signed(''), mk(event))).toMatchObject({
      type: 'message',
      conversationKey: 'T1:D1:1.1',
      conversationRef: 'D1:1.1',
      text: 'hi',
    });
    expect(adapter.parse(signed(''), mk({ ...event, bot_id: 'B' }))).toBeNull();
    expect(adapter.parse(signed(''), mk({ ...event, subtype: 'message_changed' }))).toBeNull();
  });
  it('allows file_share / thread_broadcast but not other subtypes', () => {
    const event = {
      type: 'message',
      channel_type: 'im',
      user: 'U1',
      channel: 'D1',
      ts: '1.1',
      text: 'hi',
    };
    const mk = (e: object) => Buffer.from(JSON.stringify({ type: 'event_callback', event: e }));
    expect(adapter.parse(signed(''), mk({ ...event, subtype: 'file_share' }))).toMatchObject({
      type: 'message',
    });
    expect(adapter.parse(signed(''), mk({ ...event, subtype: 'thread_broadcast' }))).toMatchObject({
      type: 'message',
    });
    expect(adapter.parse(signed(''), mk({ ...event, subtype: 'message_deleted' }))).toBeNull();
    expect(adapter.parse(signed(''), mk({ ...event, subtype: 'bot_message' }))).toBeNull();
  });
  it('acks but does not re-forward redelivered events', () => {
    const event = {
      type: 'message',
      channel_type: 'im',
      user: 'U1',
      channel: 'D1',
      ts: '1.1',
      text: 'hi',
    };
    const mk = (id: string) =>
      Buffer.from(JSON.stringify({ type: 'event_callback', event_id: id, event }));
    expect(adapter.parse(signed(''), mk('Ev1'))).toMatchObject({ type: 'message' });
    expect(adapter.parse(signed(''), mk('Ev1'))).toBeNull();
    const retry = { headers: { ...signed('').headers, 'x-slack-retry-num': '1' } };
    expect(adapter.parse(retry, mk('Ev2'))).toMatchObject({ type: 'message' });
    expect(adapter.parse(retry, mk('Ev2'))).toBeNull();
  });
  it('fails closed with 503 when the dedupe set is full of live ids', () => {
    const event = { type: 'message', channel_type: 'im', user: 'U1', channel: 'D1', ts: '1.1' };
    const mk = (id: string) =>
      Buffer.from(JSON.stringify({ type: 'event_callback', event_id: id, event }));
    const fresh = createSlackAdapter({ signingSecret: SECRET, botToken: 'x', now: () => NOW_MS });
    const capacity = 10_000;
    for (let i = 0; i < capacity; i++) fresh.parse(signed(''), mk(`E${String(i)}`));
    expect(() => fresh.parse(signed(''), mk('Enew'))).toThrow(WebhookRejected);
    expect(fresh.parse(signed(''), mk('E0'))).toBeNull();
  });
  it('computes the HMAC over raw bytes', () => {
    const raw = Buffer.from([0x7b, 0xff, 0xfe, 0x7d]);
    const ts = String(NOW_S);
    const hmac = createHmac('sha256', SECRET).update(`v0:${ts}:`).update(raw).digest('hex');
    const headers = { 'x-slack-request-timestamp': ts, 'x-slack-signature': `v0=${hmac}` };
    expect(adapter.verify({ headers }, raw)).toBe(true);
  });
  it('maps button clicks to approval actions', () => {
    const payload = {
      type: 'block_actions',
      user: { id: 'U1' },
      team: { id: 'T1' },
      channel: { id: 'D1' },
      message: { ts: '2.2' },
      actions: [{ action_id: 'reject', value: JSON.stringify({ approvalId: 'A1', code: 'c1' }) }],
    };
    const raw = Buffer.from(new URLSearchParams({ payload: JSON.stringify(payload) }).toString());
    const req = signed('', NOW_S, 'application/x-www-form-urlencoded');
    expect(adapter.parse(req, raw)).toMatchObject({
      type: 'approval',
      approve: false,
      code: 'c1',
      approvalId: 'A1',
    });
  });
});

describe('slack render/send', () => {
  const approval = {
    approvalId: 'A1',
    riskClass: 'write_reversible',
    summary: 's',
    expiresAt: 'x',
    code: 'c1',
  };
  it('renders approve/reject buttons or a link button', () => {
    const buttons = JSON.stringify(adapter.render([{ kind: 'approval', text: 't', approval }]));
    expect(buttons).toContain('"action_id":"approve"');
    const link = JSON.stringify(
      adapter.render([
        {
          kind: 'approval',
          text: 't',
          approval: { ...approval, webLink: 'https://w/?approval=A1' },
        },
      ]),
    );
    expect(link).toContain('https://w/?approval=A1');
    expect(link).not.toContain('"action_id"');
  });
  it('posts with bearer token and thread_ts; ok:false is a 4xx', async () => {
    fetchFn.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ ok: true }) });
    const dest = { kind: 'slack' as const, conversationRef: 'D1:1.1', externalUserId: 'U1' };
    await adapter.send(dest, adapter.render([{ kind: 'reply', text: 'yo' }]));
    const init = fetchFn.mock.calls[0]?.[1] as { headers: Record<string, string>; body: string };
    expect(init.headers.authorization).toBe('Bearer xoxb');
    expect(JSON.parse(init.body)).toMatchObject({ channel: 'D1', thread_ts: '1.1' });
    fetchFn.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ ok: false }) });
    await expect(adapter.send(dest, {})).rejects.toBeInstanceOf(ProviderError);
  });

  it('drops replayed interactive block_actions webhooks', () => {
    const payload = JSON.stringify({
      type: 'block_actions',
      trigger_id: 'trig-1',
      user: { id: 'U1' },
      channel: { id: 'C1' },
      actions: [{ action_id: 'approve', value: JSON.stringify({ approvalId: 'A1', code: 'c1' }) }],
    });
    const raw = Buffer.from(new URLSearchParams({ payload }).toString());
    const req = { headers: { 'content-type': 'application/x-www-form-urlencoded' } };
    expect(adapter.parse(req, raw)).toMatchObject({ type: 'approval', approve: true, code: 'c1' });
    expect(adapter.parse(req, raw)).toBeNull();
  });
});
