import { testSigningKey } from '@magnet/service-kit/testing';
import { describe, expect, it, vi } from 'vitest';
import { createTeamsAdapter, stripMentions } from './teams.js';
import { ProviderError } from './types.js';

const APP_ID = 'app-1';
const NOW_MS = 1_700_000_000_000;
const TOKEN_TTL = 3600;
const key = await testSigningKey();
const { publicKey } = key;
const fetchFn = vi.fn();
const adapter = createTeamsAdapter({
  appId: APP_ID,
  appPassword: 'pw',
  keys: () => Promise.resolve(publicKey),
  fetchFn: fetchFn as unknown as typeof fetch,
  now: () => NOW_MS,
});

const jwt = (aud: string, claims: Record<string, unknown> = {}): Promise<string> =>
  key.sign(claims, { issuer: 'https://api.botframework.com', audience: aud, expiresIn: '1h' });
const withAuth = async (aud: string, claims: Record<string, unknown> = {}) => ({
  headers: { authorization: `Bearer ${await jwt(aud, claims)}` },
});

const SERVICE_URL = 'https://smba.trafficmanager.net/';
const activity = {
  type: 'message',
  id: 'm1',
  serviceUrl: SERVICE_URL,
  text: '<at>Bot</at> hello',
  from: { id: 'u1', name: 'Ann' },
  conversation: { id: 'c1', tenantId: 't1' },
};

const body = (serviceUrl: string): Buffer =>
  Buffer.from(JSON.stringify({ ...activity, serviceUrl }));

describe('teams', () => {
  it('verifies the bot framework JWT', async () => {
    expect(await adapter.verify(await withAuth(APP_ID), body(SERVICE_URL))).toBe(true);
    await expect(adapter.verify(await withAuth('other'), body(SERVICE_URL))).rejects.toThrow();
    expect(await adapter.verify({ headers: {} }, body(SERVICE_URL))).toBe(false);
  });

  it('rejects non-allow-listed, non-https and claim-mismatched service URLs', async () => {
    const auth = await withAuth(APP_ID);
    expect(await adapter.verify(auth, body('https://evil.example/'))).toBe(false);
    expect(await adapter.verify(auth, body('http://smba.trafficmanager.net/'))).toBe(false);
    expect(await adapter.verify(auth, body('https://botframework.com.evil.io/'))).toBe(false);
    const good = await withAuth(APP_ID, { serviceurl: SERVICE_URL });
    expect(await adapter.verify(good, body(SERVICE_URL))).toBe(true);
    const other = await withAuth(APP_ID, { serviceurl: 'https://x.botframework.com/' });
    expect(await adapter.verify(other, body(SERVICE_URL))).toBe(false);
  });

  it('honours a configured host list and re-validates before sending', async () => {
    const custom = createTeamsAdapter({
      appId: APP_ID,
      appPassword: 'pw',
      keys: () => Promise.resolve(publicKey),
      serviceUrlHosts: ['bot.corp.test'],
    });
    expect(await custom.verify(await withAuth(APP_ID), body('https://bot.corp.test/'))).toBe(true);
    expect(await custom.verify(await withAuth(APP_ID), body(SERVICE_URL))).toBe(false);
    const ref = JSON.stringify({ serviceUrl: 'https://169.254.169.254/', conversationId: 'c1' });
    const dest = { kind: 'teams' as const, conversationRef: ref, externalUserId: 'u1' };
    fetchFn.mockClear();
    await expect(adapter.send(dest, {})).rejects.toBeInstanceOf(ProviderError);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('strips mentions and keys by tenant:conversation', () => {
    expect(stripMentions('<at>Bot</at> hi')).toBe('hi');
    const parsed = adapter.parse({ headers: {} }, Buffer.from(JSON.stringify(activity)));
    expect(parsed).toMatchObject({ type: 'message', text: 'hello', conversationKey: 't1:c1' });
  });

  it('maps card submit to an approval action', () => {
    const value = { action: 'approve', approvalId: 'A1', code: 'c1' };
    const parsed = adapter.parse(
      { headers: {} },
      Buffer.from(JSON.stringify({ ...activity, id: 'a-submit', text: '', value })),
    );
    expect(parsed).toMatchObject({ type: 'approval', approve: true, code: 'c1', approvalId: 'A1' });
  });

  it('renders cards and sends with a cached token', async () => {
    const approval = { approvalId: 'A1', riskClass: 'r', summary: 's', expiresAt: 'x', code: 'c1' };
    const card = JSON.stringify(adapter.render([{ kind: 'approval', text: 't', approval }]));
    expect(card).toContain('Action.Submit');
    expect(
      JSON.stringify(
        adapter.render([
          { kind: 'approval', text: 't', approval: { ...approval, webLink: 'https://w' } },
        ]),
      ),
    ).toContain('Action.OpenUrl');
    fetchFn.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ access_token: 'tok', expires_in: TOKEN_TTL }),
    });
    fetchFn.mockResolvedValue({ ok: true });
    const ref = JSON.stringify({ serviceUrl: SERVICE_URL, conversationId: 'c1' });
    const dest = { kind: 'teams' as const, conversationRef: ref, externalUserId: 'u1' };
    await adapter.send(dest, { type: 'message', text: 'a' });
    await adapter.send(dest, { type: 'message', text: 'b' });
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(fetchFn.mock.calls[1]?.[0]).toBe(
      'https://smba.trafficmanager.net/v3/conversations/c1/activities',
    );
  });

  it('drops replayed activity.id webhooks', () => {
    const raw = Buffer.from(
      JSON.stringify({
        type: 'message',
        id: 'act-replay-1',
        text: 'hello',
        serviceUrl: SERVICE_URL,
        from: { id: 'u1', name: 'Ann' },
        conversation: { id: 'c1', tenantId: 't1' },
      }),
    );
    expect(adapter.parse({ headers: {} }, raw)).toMatchObject({ type: 'message', text: 'hello' });
    expect(adapter.parse({ headers: {} }, raw)).toBeNull();
  });
});
