import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable, Writable } from 'node:stream';
import type { Client } from '@connectrpc/connect';
import type { UserDirectory } from '@magnet/guard-proto';
import { createLogger } from '@magnet/service-kit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLeaseCapResolver } from './lease-cap.js';
import type { BodyResult, PostForBody } from './lease-client.js';
import { startLeaseLoop } from './lease-loop.js';
import type { LeaseLoop } from './lease-loop.js';
import {
  KEY,
  KEY_ID,
  NOW,
  PUBLIC_KEYS,
  activePayload,
  fakeLicensePool,
  revokedPayload,
  signToken,
} from './lease-harness.js';
import { createRoutes } from './routes.js';
import type { Verifier } from './routes.js';
import { stubAgents } from './test-helpers.js';

const ADMIN_ID = '01HZ0000000000000000000009';
const URL_OK = 'https://license.example.test';
const originalEnv = process.env.MAGNET_ADMIN_EMAILS;
let loop: LeaseLoop | undefined;

/** The license server's answer to the next request. */
const answerOf = (payload: unknown): BodyResult => ({
  status: 200,
  body: JSON.stringify({ response: signToken(payload) }),
});

afterEach(async () => {
  await loop?.stop();
  loop = undefined;
  vi.clearAllMocks();
  if (originalEnv === undefined) delete process.env.MAGNET_ADMIN_EMAILS;
  else process.env.MAGNET_ADMIN_EMAILS = originalEnv;
});

interface Options {
  email?: string;
  verified?: boolean;
  envKey?: string;
  failWrite?: boolean;
  /** The license server's answers, in order; then a network error. */
  answers?: BodyResult[];
}

/** What a handler answered. */
class Reply {
  constructor(
    readonly status: number,
    private readonly raw: string,
  ) {}
  text(): Promise<string> {
    return Promise.resolve(this.raw);
  }
  json(): Promise<unknown> {
    return Promise.resolve(JSON.parse(this.raw));
  }
}

/**
 * Calls the request handler with a fake request and response: the sandbox does not allow listening
 * on a port, and the handler needs nothing else.
 */
async function call(
  handler: (req: IncomingMessage, res: ServerResponse) => unknown,
  method: string,
  path: string,
  body?: string,
): Promise<Reply> {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(body)]), {
    method,
    url: path,
    headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
  }) as unknown as IncomingMessage;
  let status = 0;
  let raw = '';
  let done: () => void = () => undefined;
  const finished = new Promise<void>((resolve) => {
    done = resolve;
  });
  const res = {
    headersSent: false,
    setHeader: () => undefined,
    writeHead: (code: number) => {
      status = code;
    },
    end: (chunk?: string) => {
      raw += chunk ?? '';
      done();
    },
  } as unknown as ServerResponse;
  await handler(req, res);
  await finished;
  return new Reply(status, raw);
}

/** A lease loop over the pool with a stubbed license server; PUT triggers it. */
function leaseLoopOf(pool: ReturnType<typeof fakeLicensePool>['pool'], o: Options, logger: never) {
  const answers = [...(o.answers ?? [])];
  const post = vi.fn<PostForBody>(() => {
    const next = answers.shift();
    return next
      ? Promise.resolve(next)
      : Promise.reject(Object.assign(new Error('x'), { code: 'ECONNREFUSED' }));
  });
  const deps = {
    pool,
    licenseKey: o.envKey,
    licenseServerUrl: URL_OK,
    licensePublicKeys: PUBLIC_KEYS,
  };
  const resolver = createLeaseCapResolver(deps);
  loop = startLeaseLoop({
    ...deps,
    logger,
    resolver,
    post,
    clearUserCache: vi.fn(),
    adminEmails: () => [],
  });
  return { post, loop };
}

async function start(options: Options = {}) {
  const { email = 'boss@example.com', verified = true, envKey, failWrite } = options;
  process.env.MAGNET_ADMIN_EMAILS = 'boss@example.com';
  const store = fakeLicensePool({
    failOn: failWrite ? /^INSERT INTO runtime\.instance_license/ : undefined,
  });
  const lines: string[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _enc, done) {
      lines.push(chunk.toString());
      done();
    },
  });
  const logger = createLogger('test', 'debug', sink);
  const verify: Verifier = {
    verify: () =>
      Promise.resolve({
        issuer: 'i',
        subject: 's',
        preferredUsername: 'p',
        email,
        emailVerified: verified,
      }),
  };
  const directory = {
    ensureUser: () =>
      Promise.resolve({ userId: ADMIN_ID, username: 'a', defaultAgentId: '', status: 'approved' }),
  } as unknown as Client<typeof UserDirectory>;
  const lease = leaseLoopOf(store.pool, options, logger as never);
  await lease.loop.idle();
  const handler = createRoutes({
    verifier: verify,
    userDirectory: directory,
    agents: stubAgents(() => ({})),
    pool: store.pool,
    webOrigin: 'https://app.example',
    licenseKey: envKey,
    licenseServerUrl: URL_OK,
    licensePublicKeys: PUBLIC_KEYS,
    renewLease: () => lease.loop.runNow(),
    now: () => NOW,
    logger,
  });
  const put = (body: string | object): Promise<Reply> =>
    call(
      handler,
      'PUT',
      '/v1/admin/license',
      typeof body === 'string' ? body : JSON.stringify(body),
    );
  const me = (): Promise<Reply> => call(handler, 'GET', '/v1/me');
  return { put, me, store: store.state, post: lease.post, logs: () => lines.join('') };
}

const writes = (store: ReturnType<typeof fakeLicensePool>['state']): number =>
  store.log.filter((sql) => sql.startsWith('INSERT INTO runtime.instance_license')).length;

describe('PUT /v1/admin/license: who may write', () => {
  it.each([
    ['a non-admin address', { email: 'other@example.com' }],
    ['an admin address that is not verified', { verified: false }],
  ])('403 for %s, and nothing is written or requested', async (_label, options) => {
    const t = await start(options);
    const before = t.store.log.length;
    const res = await t.put({ key: KEY });
    expect(res.status).toBe(403);
    expect(writes(t.store)).toBe(0);
    expect(t.post).not.toHaveBeenCalled();
    expect(t.store.log.length).toBe(before);
  });
});

describe('PUT /v1/admin/license: the key', () => {
  it('saves the key through platform_api_license, requests a lease and answers the new state', async () => {
    const t = await start({ answers: [answerOf(activePayload({ max_accounts: 3 }))] });
    const res = await t.put({ key: `  ${KEY.slice(0, 5)}\n${KEY.slice(5)}  ` });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(KEY);
    expect(JSON.parse(text)).toEqual({
      license: expect.objectContaining({
        ...{ state: 'active', maxAccounts: 3, keyId: KEY_ID, keySource: 'settings' },
        ...{ lastRenewalOk: true, licenseServerUrl: URL_OK },
      }) as unknown,
    });
    expect(t.store.savedKey).toBe(KEY);
    expect(t.post).toHaveBeenCalledTimes(1);
    const sqls = t.store.log;
    expect(sqls.indexOf('SET LOCAL ROLE platform_api_license')).toBeLessThan(
      sqls.findIndex((q) => q.startsWith('INSERT INTO runtime.instance_license')),
    );
  });

  it('answers revoked when the license server revokes the key', async () => {
    const t = await start({ answers: [answerOf(revokedPayload('revoked'))] });
    const res = await t.put({ key: KEY });
    expect(await res.json()).toMatchObject({ license: { state: 'revoked', maxAccounts: 1 } });
  });

  it.each(['unknown_key', 'bound_elsewhere'])('answers invalid with reason %s', async (reason) => {
    const t = await start({ answers: [answerOf(revokedPayload(reason))] });
    const res = await t.put({ key: KEY });
    expect(await res.json()).toMatchObject({ license: { state: 'invalid', reason } });
  });

  it('answers unregistered with lastRenewalOk false when the license server is unreachable', async () => {
    const t = await start();
    const res = await t.put({ key: KEY });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      license: { state: 'unregistered', lastRenewalOk: false, keySource: 'settings' },
    });
  });

  it('GET /v1/me then shows the saved key as settings, to an admin, and never contains the key', async () => {
    const t = await start({ answers: [answerOf(activePayload())] });
    await t.put({ key: KEY });
    const body = await (await t.me()).text();
    expect(body).not.toContain(KEY);
    expect(JSON.parse(body)).toMatchObject({ license: { state: 'active', keySource: 'settings' } });
  });

  it('409 key_from_environment when MAGNET_LICENSE_KEY is set, and nothing is written', async () => {
    const t = await start({ envKey: 'env-key' });
    const res = await t.put({ key: KEY });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'key_from_environment' });
    expect(writes(t.store)).toBe(0);
  });

  it('an environment key of only whitespace does not block the write', async () => {
    const t = await start({ envKey: ' \n' });
    expect((await t.put({ key: KEY })).status).toBe(200);
  });

  it.each([
    ['empty after trimming', { key: ' \n ' }, 'key_empty'],
    ['over 4096 characters', { key: `mlk_${'a'.repeat(4093)}` }, 'key_too_large'],
    ['without the mlk_ prefix', { key: 'not.a.key' }, 'key_malformed'],
    ['a number', { key: 12345 }, 'invalid_body'],
    ['an object', { key: { a: 1 } }, 'invalid_body'],
    ['missing', {}, 'invalid_body'],
    ['an array body', [KEY], 'invalid_body'],
    ['not JSON', 'not json at all', 'invalid_body'],
  ])('400 %s, and nothing is written or requested', async (_label, body, code) => {
    const t = await start();
    const res = await t.put(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code });
    expect(writes(t.store)).toBe(0);
    expect(t.post).not.toHaveBeenCalled();
  });

  it('413 for a body over 8 KB, and nothing is written', async () => {
    const t = await start();
    const res = await t.put({ key: 'a'.repeat(9000) });
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ code: 'payload_too_large' });
    expect(writes(t.store)).toBe(0);
  });

  it('500 without the key or the database text when the write fails, and the key is not logged', async () => {
    const t = await start({ failWrite: true });
    const res = await t.put({ key: KEY });
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain(KEY);
    expect(t.logs()).not.toContain(KEY);
    expect(t.store.log).toContain('ROLLBACK');
    expect(t.post).not.toHaveBeenCalled();
  });

  it('logs the key id and the state, and nothing of the key or the token, on success', async () => {
    const answer = answerOf(activePayload());
    const t = await start({ answers: [answer] });
    await t.put({ key: KEY });
    const logs = t.logs();
    expect(logs).toContain(`"keyId":"${KEY_ID}"`);
    expect(logs).toContain('"state":"active"');
    expect(logs).not.toContain(KEY);
    expect(logs).not.toContain(
      (JSON.parse(answer.body) as { response: string }).response.split('.')[2],
    );
  });
});

describe('the production wiring', () => {
  it('never passes lease public keys: main.ts and the loop wiring leave the compiled-in keys in place', () => {
    const main = readFileSync(new URL('./main.ts', import.meta.url), 'utf8');
    expect(main).not.toMatch(/licensePublicKeys|publicKeys|PUBLIC_KEYS/);
    const status = readFileSync(new URL('./license-status.ts', import.meta.url), 'utf8');
    expect(status).not.toMatch(/process\.env\.[A-Z_]*PUBLIC/);
  });
});
