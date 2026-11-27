import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable, Writable } from 'node:stream';
import type { Client } from '@connectrpc/connect';
import type { UserDirectory } from '@magnet/guard-proto';
import { createLogger } from '@magnet/service-kit';
import type { LicenseKeyResult } from '@magnet/service-kit';
import type pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRoutes } from './routes.js';
import type { Verifier } from './routes.js';
import { stubAgents } from './test-helpers.js';

const ADMIN_ID = '01HZ0000000000000000000009';
const KEY = 'good.signed.KEYSECRET';
const NOW = Date.parse('2026-12-01T00:00:00Z');
const CLAIMS = {
  keyId: 'key-001',
  holder: 'Acme Ltd',
  tier: 'paid' as const,
  maxAccounts: 50,
  issuedAt: NOW / 1000 - 86_400,
  expiresAt: NOW / 1000 + 86_400 * 100,
  offline: false,
};
const originalEnv = process.env.MAGNET_ADMIN_EMAILS;

/** Accepts KEY, calls EXPIRED a correctly signed key, and refuses the rest with a named reason. */
const verifier = vi.fn((raw: unknown): Promise<LicenseKeyResult> => {
  if (raw === KEY) return Promise.resolve({ ok: true, claims: CLAIMS });
  if (raw === 'revoked.key.x') return Promise.resolve({ ok: false, reason: 'revoked' });
  const reason = raw === 'sig.key.x' ? 'signature' : 'malformed';
  return Promise.resolve({ ok: false, reason });
});

/** The pool: a fake with one stored row and a log of every statement and its parameters. */
function fakePool(failWrite = false) {
  const log: { sql: string; params?: unknown[] | undefined }[] = [];
  const state: { stored?: string } = {};
  const client = {
    query: vi.fn((sql: string, params?: unknown[]) => {
      log.push({ sql, params });
      if (sql.startsWith('INSERT INTO runtime.instance_license')) {
        if (failWrite)
          return Promise.reject(Object.assign(new Error(`row ${KEY}`), { code: '42501' }));
        state.stored = params?.[0] as string;
      }
      const rows =
        sql.startsWith('SELECT license_key') && state.stored ? [{ license_key: state.stored }] : [];
      return Promise.resolve({ rows });
    }),
    release: vi.fn(),
  };
  const pool = {
    query: vi.fn(() =>
      Promise.resolve({
        rows: [
          { instance_id: '3f6c1d0e-8a52-4b1f-9c57-0d2b7a4e9f10', first_started_at: new Date(NOW) },
        ],
      }),
    ),
    connect: vi.fn(() => Promise.resolve(client)),
  } as unknown as pg.Pool;
  return { pool, log, state };
}

afterEach(() => {
  vi.clearAllMocks();
  if (originalEnv === undefined) delete process.env.MAGNET_ADMIN_EMAILS;
  else process.env.MAGNET_ADMIN_EMAILS = originalEnv;
});

interface Options {
  email?: string;
  verified?: boolean;
  envKey?: string;
  failWrite?: boolean;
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

async function start(options: Options = {}) {
  const { email = 'boss@example.com', verified = true, envKey, failWrite } = options;
  process.env.MAGNET_ADMIN_EMAILS = 'boss@example.com';
  const store = fakePool(failWrite);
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
  const handler = createRoutes({
    verifier: verify,
    userDirectory: directory,
    agents: stubAgents(() => ({})),
    pool: store.pool,
    webOrigin: 'https://app.example',
    licenseKey: envKey,
    licenseVerifier: verifier,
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
  return { put, me, store, logs: () => lines.join('') };
}

const writes = (store: ReturnType<typeof fakePool>): number =>
  store.log.filter((l) => l.sql.startsWith('INSERT')).length;

describe('PUT /v1/admin/license: who may write', () => {
  it.each([
    ['a non-admin address', { email: 'other@example.com' }],
    ['an admin address that is not verified', { verified: false }],
  ])('403 for %s, and nothing is written or checked', async (_label, options) => {
    const t = await start(options);
    const res = await t.put({ key: KEY });
    expect(res.status).toBe(403);
    expect(writes(t.store)).toBe(0);
    expect(verifier).not.toHaveBeenCalled();
    expect(t.store.log).toEqual([]);
  });
});

describe('PUT /v1/admin/license: the key', () => {
  it('saves a verified key through platform_api_license and answers the status without the key', async () => {
    const t = await start();
    const res = await t.put({ key: `  ${KEY.slice(0, 5)}\n${KEY.slice(5)}  ` });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('KEYSECRET');
    expect(JSON.parse(text)).toEqual({
      license: expect.objectContaining({
        state: 'valid',
        holder: 'Acme Ltd',
        keyId: 'key-001',
        keySource: 'settings',
      }) as unknown,
    });
    const insert = t.store.log.find((l) => l.sql.startsWith('INSERT'));
    // The stored key is the normalised one; key_id comes from the verified claims; set_by is the caller.
    expect(insert?.params).toEqual([KEY, 'key-001', ADMIN_ID]);
    const sqls = t.store.log.map((l) => l.sql);
    expect(sqls.indexOf('SET LOCAL ROLE platform_api_license')).toBeLessThan(
      sqls.findIndex((q) => q.startsWith('INSERT')),
    );
    expect(sqls).toContain('COMMIT');
  });

  it('GET /v1/me then shows the saved key as settings, to an admin, and never contains the key', async () => {
    const t = await start();
    await t.put({ key: KEY });
    const body = await (await t.me()).text();
    expect(body).not.toContain('KEYSECRET');
    expect(JSON.parse(body)).toMatchObject({ license: { state: 'valid', keySource: 'settings' } });
  });

  it('409 key_from_environment when MAGNET_LICENSE_KEY is set, and nothing is written', async () => {
    const t = await start({ envKey: 'env-key' });
    const res = await t.put({ key: KEY });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'key_from_environment' });
    expect(t.store.log).toEqual([]);
  });

  it('an environment key of only whitespace does not block the write', async () => {
    const t = await start({ envKey: ' \n' });
    expect((await t.put({ key: KEY })).status).toBe(200);
  });

  it.each([
    ['empty after trimming', { key: ' \n ' }, 'key_empty'],
    ['over 4096 characters', { key: 'a'.repeat(4097) }, 'key_too_large'],
    ['malformed', { key: 'not.a.key' }, 'key_invalid'],
    ['a bad signature', { key: 'sig.key.x' }, 'key_invalid'],
    ['withdrawn', { key: 'revoked.key.x' }, 'key_revoked'],
    ['a number', { key: 12345 }, 'invalid_body'],
    ['an object', { key: { a: 1 } }, 'invalid_body'],
    ['missing', {}, 'invalid_body'],
    ['an array body', [KEY], 'invalid_body'],
    ['not JSON', 'not json at all', 'invalid_body'],
  ])('400 %s, and nothing is written', async (_label, body, code) => {
    const t = await start();
    const res = await t.put(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code });
    expect(writes(t.store)).toBe(0);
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
    expect(await res.text()).not.toContain('KEYSECRET');
    expect(t.logs()).not.toContain('KEYSECRET');
    expect(t.store.log.map((l) => l.sql)).toContain('ROLLBACK');
  });

  it('logs the key id and the state, and nothing of the key, on success', async () => {
    const t = await start();
    await t.put({ key: KEY });
    const logs = t.logs();
    expect(logs).toContain('"keyId":"key-001"');
    expect(logs).toContain('"state":"valid"');
    expect(logs).not.toContain('KEYSECRET');
  });
});

describe('the production wiring', () => {
  it('never passes a license verifier or public keys: main.ts leaves the real verifier in place', () => {
    const main = readFileSync(new URL('./main.ts', import.meta.url), 'utf8');
    const routes = readFileSync(new URL('./admin-license.ts', import.meta.url), 'utf8');
    expect(main).not.toMatch(/licenseVerifier|publicKeys|revokedKeyIds/);
    expect(routes).toMatch(/\(deps\.licenseVerifier \?\? verifyLicenseKey\)\(key\)/);
    expect(routes).not.toMatch(/publicKeys|revokedKeyIds/);
  });
});
