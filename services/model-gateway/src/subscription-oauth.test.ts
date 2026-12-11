import { createHash } from 'node:crypto';
import { Code, ConnectError } from '@connectrpc/connect';
import { describe, expect, it, vi } from 'vitest';
import {
  PENDING_TTL_MS,
  createSubscriptionOAuth,
  subscriptionProviderNames,
} from './subscription-oauth.js';
import { markReauth } from './vault-cas.js';
import { activeCredential, mergePart } from './vault-document.js';
import type { ConnectionDocument } from './vault-document.js';
import type { Credential, CredentialStore, PendingFlow } from './vault.js';

const UID = '01HZX3K8M2N4P5Q6R7S8T9V0WX';
const config = {
  ANTHROPIC_OAUTH_CLIENT_ID: 'a-client',
  ANTHROPIC_OAUTH_AUTHORIZE_URL: 'https://claude.ai/oauth/authorize',
  ANTHROPIC_OAUTH_TOKEN_URL: 'https://console.anthropic.com/v1/oauth/token',
  ANTHROPIC_OAUTH_REDIRECT_URI: 'https://console.anthropic.com/oauth/code/callback',
  OPENAI_OAUTH_CLIENT_ID: 'o-client',
  OPENAI_OAUTH_AUTHORIZE_URL: 'https://auth.openai.com/oauth/authorize',
  OPENAI_OAUTH_TOKEN_URL: 'https://auth.openai.com/oauth/token',
  OPENAI_OAUTH_REDIRECT_URI: 'http://localhost:1455/auth/callback',
  CLAUDE_SUBSCRIPTION_AVAILABLE: true,
};

function memoryStore() {
  const creds = new Map<string, ConnectionDocument>();
  const pending = new Map<string, PendingFlow>();
  const store: CredentialStore = {
    get: async (u, p) => activeCredential(creds.get(`${u}/${p}`)),
    getConnection: async (u, p) => creds.get(`${u}/${p}`),
    put: async (u, p, c) => void creds.set(`${u}/${p}`, mergePart(creds.get(`${u}/${p}`), c)),
    setAuthMode: async () => undefined,
    markNeedsReauth: async (u, p, t) => {
      const doc = markReauth(t)(creds.get(`${u}/${p}`));
      if (doc !== undefined) creds.set(`${u}/${p}`, doc);
    },
    delete: async (u, p) => void creds.delete(`${u}/${p}`),
    invalidate: () => undefined,
    getPending: async (u, p) => pending.get(`${u}/${p}`),
    putPending: async (u, p, f) => void pending.set(`${u}/${p}`, f),
    deletePending: async (u, p) => void pending.delete(`${u}/${p}`),
    putHandle: async () => undefined,
    getHandleInfo: async () => undefined,
    deleteHandle: async () => undefined,
    hasHandle: async () => false,
  };
  return { store, creds, pending };
}

function setup(tokenReply: () => Response = () => new Response('{}', { status: 400 })) {
  const mem = memoryStore();
  const fetchMock = vi.fn(async () => tokenReply());
  let t = 1_000;
  const oauth = createSubscriptionOAuth({
    store: mem.store,
    config,
    fetch: fetchMock as unknown as typeof fetch,
    now: () => t,
    random: (n) => Buffer.alloc(n, 7),
  });
  return { oauth, mem, fetchMock, advance: (ms: number) => (t += ms) };
}

/** A stored document holding only `cred`. */
const docOf = (cred: Credential): ConnectionDocument => mergePart(undefined, cred);

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status });

const jwt = (claims: object): string =>
  `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;

async function code(p: Promise<unknown>): Promise<{ code: Code; msg: string }> {
  const e = (await p.catch((x: unknown) => x)) as ConnectError;
  return { code: e.code, msg: e.rawMessage };
}

describe('start', () => {
  it('builds the anthropic authorize URL and stores the pending flow', async () => {
    const { oauth, mem } = setup();
    const url = new URL(await oauth.start(UID, 'anthropic'));
    const flow = mem.pending.get(`${UID}/anthropic`);
    expect(flow?.expiresAt).toBe(1_000 + PENDING_TTL_MS);
    const q = url.searchParams;
    expect(q.get('client_id')).toBe('a-client');
    expect(q.get('response_type')).toBe('code');
    expect(q.get('code')).toBe('true');
    expect(q.get('scope')).toBe('org:create_api_key user:profile user:inference');
    expect(q.get('code_challenge_method')).toBe('S256');
    expect(q.get('state')).toBe(flow?.state);
    const hash = createHash('sha256').update(flow?.verifier ?? '');
    expect(q.get('code_challenge')).toBe(hash.digest('base64url'));
  });

  it('builds the openai URL without the code param', async () => {
    const { oauth } = setup();
    const q = new URL(await oauth.start(UID, 'openai')).searchParams;
    expect(q.get('scope')).toBe('openid profile email offline_access');
    expect(q.get('redirect_uri')).toBe('http://localhost:1455/auth/callback');
    expect(q.has('code')).toBe(false);
  });

  it('rejects openrouter and disabled subscriptions', async () => {
    const { oauth } = setup();
    expect((await code(oauth.start(UID, 'openrouter'))).code).toBe(Code.InvalidArgument);
    const mem = memoryStore();
    const off = createSubscriptionOAuth({
      store: mem.store,
      config: { ...config, OPENAI_OAUTH_CLIENT_ID: '' },
    });
    expect(await code(off.start(UID, 'openai'))).toEqual({
      code: Code.FailedPrecondition,
      msg: 'subscription_unavailable',
    });
  });
});

describe('complete', () => {
  it('exchanges an anthropic code#state with a JSON body', async () => {
    const { oauth, mem, fetchMock } = setup(() =>
      json({
        access_token: 'at',
        refresh_token: 'rt',
        expires_in: 10,
        account: { email_address: 'a@b.c' },
      }),
    );
    await oauth.start(UID, 'anthropic');
    const flow = mem.pending.get(`${UID}/anthropic`);
    const cred = await oauth.complete(UID, 'anthropic', `abc#${flow?.state}`);
    expect(cred).toMatchObject({
      kind: 'subscription',
      accessToken: 'at',
      refreshToken: 'rt',
      expiresAt: 1_000 + 10_000,
      label: 'a@b.c',
      status: 'active',
    });
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.redirect).toBe('error'); // 307/308 would resend the code
    expect(JSON.parse(init.body as string)).toMatchObject({
      grant_type: 'authorization_code',
      code: 'abc',
      code_verifier: flow?.verifier,
      client_id: 'a-client',
    });
    expect(mem.creds.get(`${UID}/anthropic`)?.subscription).toEqual(cred);
    expect(mem.pending.size).toBe(0);
  });

  it('exchanges an openai redirect URL form-encoded and reads the id_token', async () => {
    const id = jwt({
      email: 'u@x.y',
      'https://api.openai.com/auth': { chatgpt_account_id: 'acc1' },
    });
    const { oauth, mem, fetchMock } = setup(() =>
      json({ access_token: 'at', refresh_token: 'rt', expires_in: 5, id_token: id }),
    );
    await oauth.start(UID, 'openai');
    const flow = mem.pending.get(`${UID}/openai`);
    const state = flow?.state ?? '';
    const pasted = `http://localhost:1455/auth/callback?code=thecode&state=${state}`;
    const cred = await oauth.complete(UID, 'openai', pasted);
    expect(cred).toMatchObject({ accountId: 'acc1', label: 'u@x.y' });
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const body = new URLSearchParams(init.body as string);
    expect(body.get('grant_type')).toBe('authorization_code');
    expect(body.get('code')).toBe('thecode');
    expect(body.get('code_verifier')).toBe(flow?.verifier);
  });

  it('accepts a bare openai code and rejects a state mismatch', async () => {
    const { oauth } = setup(() => json({ access_token: 'at', refresh_token: 'rt', expires_in: 1 }));
    await oauth.start(UID, 'openai');
    const bad = await code(oauth.complete(UID, 'openai', 'http://x/cb?code=c&state=bad'));
    expect(bad.msg).toBe('invalid_code');
    await expect(oauth.complete(UID, 'openai', 'barecode')).resolves.toMatchObject({
      accessToken: 'at',
    });
  });

  it('fails with link_expired for expired or missing flows', async () => {
    const { oauth, mem, advance } = setup();
    expect((await code(oauth.complete(UID, 'openai', 'c'))).msg).toBe('link_expired');
    await oauth.start(UID, 'anthropic');
    const state = mem.pending.get(`${UID}/anthropic`)?.state;
    advance(PENDING_TTL_MS + 1);
    expect(await code(oauth.complete(UID, 'anthropic', `c#${state}`))).toEqual({
      code: Code.FailedPrecondition,
      msg: 'link_expired',
    });
  });

  it('deletes the pending flow when it is found expired', async () => {
    const { oauth, mem, advance } = setup();
    await oauth.start(UID, 'openai');
    advance(PENDING_TTL_MS + 1);
    expect((await code(oauth.complete(UID, 'openai', 'c'))).msg).toBe('link_expired');
    expect(mem.pending.size).toBe(0);
  });

  it('reports a refused token redirect as provider_unavailable, not the fetch error', async () => {
    const { oauth, fetchMock } = setup();
    fetchMock.mockRejectedValue(
      new TypeError('fetch failed', { cause: new Error('unexpected redirect') }),
    );
    await oauth.start(UID, 'openai');
    const err = await code(oauth.complete(UID, 'openai', 'c'));
    expect(err).toEqual({ code: Code.Unavailable, msg: 'provider_unavailable' });
  });

  it('rejects malformed anthropic input and failed exchanges', async () => {
    const { oauth, mem } = setup();
    await oauth.start(UID, 'anthropic');
    expect((await code(oauth.complete(UID, 'anthropic', 'nohash'))).msg).toBe('invalid_code');
    const state = mem.pending.get(`${UID}/anthropic`)?.state;
    const res = await code(oauth.complete(UID, 'anthropic', `c#${state}`));
    expect(res).toEqual({ code: Code.InvalidArgument, msg: 'invalid_code' });
  });
});

describe('refresh', () => {
  const sub: Credential = {
    kind: 'subscription',
    accessToken: 'old',
    refreshToken: 'rt0',
    expiresAt: 1,
    label: 'me',
    connectedAt: 5,
    status: 'active',
  };

  it('single-flights concurrent refreshes into one fetch and stores new tokens', async () => {
    const { oauth, mem, fetchMock } = setup(() =>
      json({ access_token: 'new', refresh_token: 'rt1', expires_in: 3 }),
    );
    mem.creds.set(`${UID}/anthropic`, docOf(sub));
    const [a, b] = await Promise.all([
      oauth.refresh(UID, 'anthropic'),
      oauth.refresh(UID, 'anthropic'),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
    expect(mem.creds.get(`${UID}/anthropic`)?.subscription).toMatchObject({
      accessToken: 'new',
      refreshToken: 'rt1',
      label: 'me',
      connectedAt: 5,
      status: 'active',
    });
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.redirect).toBe('error'); // 307/308 would resend the refresh token
    expect(JSON.parse(init.body as string)).toMatchObject({
      grant_type: 'refresh_token',
      refresh_token: 'rt0',
    });
  });

  it('reports unavailable without marking needs_reauth when fetch throws', async () => {
    const { oauth, mem, fetchMock } = setup();
    fetchMock.mockImplementation(async () => {
      throw new Error('network down');
    });
    mem.creds.set(`${UID}/openai`, docOf(sub));
    expect(await code(oauth.refresh(UID, 'openai'))).toEqual({
      code: Code.Unavailable,
      msg: 'provider_refresh_unavailable',
    });
    expect(mem.creds.get(`${UID}/openai`)?.subscription).toBe(sub);
  });

  it('does not resurrect a credential deleted during refresh', async () => {
    const { oauth, mem, fetchMock } = setup();
    fetchMock.mockImplementation(async () => {
      mem.creds.delete(`${UID}/openai`);
      return json({ access_token: 'new', refresh_token: 'rt1', expires_in: 3 });
    });
    mem.creds.set(`${UID}/openai`, docOf(sub));
    expect((await code(oauth.refresh(UID, 'openai'))).msg).toBe('provider_not_connected');
    expect(mem.creds.has(`${UID}/openai`)).toBe(false);
  });

  it('returns a concurrently replaced active credential without overwriting it', async () => {
    const { oauth, mem, fetchMock } = setup();
    const replaced: Credential = { ...sub, accessToken: 'mine', refreshToken: 'rtX' };
    fetchMock.mockImplementation(async () => {
      mem.creds.set(`${UID}/openai`, docOf(replaced));
      return json({ access_token: 'new', refresh_token: 'rt1', expires_in: 3 });
    });
    mem.creds.set(`${UID}/openai`, docOf(sub));
    expect(await oauth.refresh(UID, 'openai')).toBe(replaced);
    expect(mem.creds.get(`${UID}/openai`)?.subscription).toBe(replaced);
  });

  it.each([503, 429])('reports unavailable without needs_reauth on HTTP %i', async (status) => {
    const { oauth, mem } = setup(() => json({ error: 'x' }, status));
    mem.creds.set(`${UID}/openai`, docOf(sub));
    expect(await code(oauth.refresh(UID, 'openai'))).toEqual({
      code: Code.Unavailable,
      msg: 'provider_refresh_unavailable',
    });
    expect(mem.creds.get(`${UID}/openai`)?.subscription).toBe(sub);
  });

  it('rewrites only the subscription part, keeping the key and the mode', async () => {
    const { oauth, mem } = setup(() => json({ access_token: 'new', expires_in: 3 }));
    const key: Credential = { kind: 'api_key', apiKey: 'sk-x', keyHint: '…k-x', connectedAt: 4 };
    mem.creds.set(`${UID}/anthropic`, mergePart(docOf(key), sub));
    await oauth.refresh(UID, 'anthropic');
    const stored = mem.creds.get(`${UID}/anthropic`);
    expect(stored?.apiKey).toBe(key);
    expect(stored?.authMode).toBe('api_key');
    expect(stored?.subscription).toMatchObject({ accessToken: 'new', refreshToken: 'rt0' });
  });

  it('marks needs_reauth when the refresh fails', async () => {
    const { oauth, mem } = setup(() => json({ error: 'invalid_grant' }, 400));
    mem.creds.set(`${UID}/openai`, docOf(sub));
    expect(await code(oauth.refresh(UID, 'openai'))).toEqual({
      code: Code.FailedPrecondition,
      msg: 'provider_needs_reauth',
    });
    expect(mem.creds.get(`${UID}/openai`)?.subscription).toMatchObject({ status: 'needs_reauth' });
  });

  it('keeps a sign-in that lands after the rejected refresh re-read the store', async () => {
    const { oauth, mem } = setup(() => json({ error: 'invalid_grant' }, 400));
    mem.creds.set(`${UID}/openai`, docOf(sub));
    const fresh: Credential = { ...sub, accessToken: 'fresh', refreshToken: 'rt-fresh' };
    const read = mem.store.getConnection;
    let reads = 0;
    mem.store.getConnection = async (u, p) => {
      const doc = await read(u, p);
      reads += 1;
      if (reads === 2) mem.creds.set(`${UID}/openai`, docOf(fresh));
      return doc;
    };
    expect((await code(oauth.refresh(UID, 'openai'))).msg).toBe('provider_needs_reauth');
    expect(mem.creds.get(`${UID}/openai`)?.subscription).toBe(fresh);
  });
});

describe('claude subscription flag', () => {
  const unavailable = { code: Code.FailedPrecondition, msg: 'subscription_unavailable' };
  const sub: Credential = {
    kind: 'subscription',
    accessToken: 'old',
    refreshToken: 'rt0',
    expiresAt: 1,
    label: 'me',
    connectedAt: 5,
    status: 'active',
  };
  const gated = [
    ['flag off, client id set', { CLAUDE_SUBSCRIPTION_AVAILABLE: false }],
    ['flag on, client id empty', { ANTHROPIC_OAUTH_CLIENT_ID: '' }],
  ] as const;

  it.each(gated)('refuses anthropic start, complete and refresh: %s', async (_name, over) => {
    const mem = memoryStore();
    mem.creds.set(`${UID}/anthropic`, docOf(sub));
    const fetchMock = vi.fn();
    const oauth = createSubscriptionOAuth({
      store: mem.store,
      config: { ...config, ...over },
      fetch: fetchMock as unknown as typeof fetch,
    });
    expect(await code(oauth.start(UID, 'anthropic'))).toEqual(unavailable);
    expect(await code(oauth.complete(UID, 'anthropic', 'c#s'))).toEqual(unavailable);
    expect(await code(oauth.refresh(UID, 'anthropic'))).toEqual(unavailable);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mem.pending.size).toBe(0);
    expect(mem.creds.get(`${UID}/anthropic`)?.subscription).toBe(sub);
    expect(subscriptionProviderNames({ ...config, ...over })).toEqual(['openai']);
  });

  it('allows anthropic flows when the flag is on and the client id is set', async () => {
    const { oauth, mem } = setup(() =>
      json({ access_token: 'at', refresh_token: 'rt', expires_in: 1 }),
    );
    expect(subscriptionProviderNames(config)).toEqual(['anthropic', 'openai']);
    await oauth.start(UID, 'anthropic');
    const state = mem.pending.get(`${UID}/anthropic`)?.state;
    await expect(oauth.complete(UID, 'anthropic', `c#${state}`)).resolves.toMatchObject({
      accessToken: 'at',
    });
    await expect(oauth.refresh(UID, 'anthropic')).resolves.toMatchObject({ status: 'active' });
  });

  it('gates openai on its client id only', async () => {
    const off = { ...config, CLAUDE_SUBSCRIPTION_AVAILABLE: false };
    expect(subscriptionProviderNames(off)).toEqual(['openai']);
    expect(subscriptionProviderNames({ ...off, OPENAI_OAUTH_CLIENT_ID: '' })).toEqual([]);
    const mem = memoryStore();
    const oauth = createSubscriptionOAuth({ store: mem.store, config: off });
    await expect(oauth.start(UID, 'openai')).resolves.toContain('auth.openai.com');
  });
});
