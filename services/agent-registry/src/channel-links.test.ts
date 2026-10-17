import { Code, ConnectError, createContextValues } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import { peerSpiffeId, spiffeId } from '@magnet/service-kit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CHANNEL_LINKS_ALLOWED_CALLERS, createChannelLinksHandlers } from './channel-links.js';
import {
  CODE_ALPHABET,
  CODE_LENGTH,
  generateLinkCode,
  hashLinkCode,
} from './channel-links-store.js';
import { validatePrefs } from './channel-prefs.js';

const TAIL_LEN = 25;
const RADIX = 32;
const SAMPLES = 50;
const unique = (): string =>
  '0' +
  Array.from({ length: TAIL_LEN }, () => CODE_ALPHABET[Math.floor(Math.random() * RADIX)]).join('');

const hasDb = Boolean(process.env.DATABASE_URL);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const handlers = createChannelLinksHandlers(pool);
const ctxFor = (peer: string): HandlerContext =>
  ({ values: createContextValues().set(peerSpiffeId, spiffeId(peer)) }) as HandlerContext;
const codeOf = async (p: Promise<unknown>): Promise<Code> =>
  ConnectError.from(await p.catch((e: unknown) => e)).code;
const later = (fn: () => unknown): Promise<unknown> => Promise.resolve().then(fn);

afterAll(async () => {
  await pool.end();
});

describe('caller allowlist', () => {
  it('denies callers outside the allowlist', async () => {
    const ctx = ctxFor('evals-analytics');
    const calls: Array<() => unknown> = [
      () => handlers.resolveChannelSender({} as never, ctx),
      () => handlers.confirmLinkCode({} as never, ctx),
      () => handlers.getNotificationRoute({} as never, ctx),
      () => handlers.getAgentNotificationPrefs({} as never, ctx),
    ];
    for (const call of calls) {
      expect(await codeOf(later(call))).toBe(Code.PermissionDenied);
    }
  });
  it('maps getAgentNotificationPrefs to platform-api and agent-runtime', () => {
    expect(CHANNEL_LINKS_ALLOWED_CALLERS.getAgentNotificationPrefs).toEqual([
      spiffeId('platform-api'),
      spiffeId('agent-runtime'),
    ]);
  });
  it('rejects invalid input from an allowed caller', async () => {
    const call = (): unknown =>
      handlers.confirmLinkCode({ userId: 'nope', code: 'X' } as never, ctxFor('platform-api'));
    expect(await codeOf(later(call))).toBe(Code.InvalidArgument);
  });
});

describe('link codes', () => {
  it('generates Crockford base32 codes', () => {
    const re = new RegExp(`^[${CODE_ALPHABET}]{${CODE_LENGTH}}$`);
    for (let i = 0; i < SAMPLES; i++) expect(generateLinkCode()).toMatch(re);
  });
  it('hashes the uppercased code to sha256 hex', () => {
    expect(hashLinkCode('abcd1234')).toBe(hashLinkCode('ABCD1234'));
    expect(hashLinkCode('ABCD1234')).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('createLinkCode validation', () => {
  const gwCtx = ctxFor('channel-gateway');
  const over = 'a'.repeat(2049);
  it.each([
    [{ kind: 'slack', externalUserId: 'u', display: over, address: '' }],
    [{ kind: 'slack', externalUserId: 'u', display: '', address: over }],
    [{ kind: 'slack', externalUserId: 'a'.repeat(257), display: '', address: '' }],
  ])('rejects oversize field %#', async (req) => {
    const call = (): unknown => handlers.createLinkCode(req as never, gwCtx);
    expect(await codeOf(later(call))).toBe(Code.InvalidArgument);
  });
});

describe('setAgentNotificationPrefs input', () => {
  it.each([-1, 1.5, 2147483648])('rejects expectedVersion %s', async (expectedVersion) => {
    const req = {
      userId: unique(),
      agentId: unique(),
      prefs: { timezone: 'UTC', batchWindowSecs: 900 },
      expectedVersion,
    };
    const call = (): unknown =>
      handlers.setAgentNotificationPrefs(req as never, ctxFor('platform-api'));
    expect(await codeOf(later(call))).toBe(Code.InvalidArgument);
  });
});

describe('validatePrefs', () => {
  const ok = { timezone: 'Europe/Berlin', batchWindowSecs: 900 };
  it('accepts valid prefs and defaults empty timezone', () => {
    expect(validatePrefs({ ...ok, quietStartMin: 0, quietEndMin: 1439 }).timezone).toBe(
      'Europe/Berlin',
    );
    expect(validatePrefs({ ...ok, timezone: '' }).timezone).toBe('UTC');
  });
  it.each([
    [{ ...ok, quietStartMin: 1440, quietEndMin: 0 }],
    [{ ...ok, quietStartMin: 5 }],
    [{ ...ok, timezone: 'Mars/Base' }],
    [{ ...ok, batchWindowSecs: 59 }],
    [{ ...ok, batchWindowSecs: 86401 }],
  ])('rejects %j', (prefs) => {
    expect(() => validatePrefs(prefs)).toThrow(ConnectError);
  });
});

describe.skipIf(!hasDb)('ChannelLinks (requires DATABASE_URL)', () => {
  const user = unique();
  const other = unique();
  const agent = unique();
  const gw = ctxFor('channel-gateway');
  const api = ctxFor('platform-api');
  const ext = `U${Math.random().toString(36).slice(2)}`;

  beforeAll(async () => {
    for (const u of [user, other]) {
      await withUserContext(pool, u, (c) =>
        c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [u, u]),
      );
    }
    await withUserContext(pool, other, (c) =>
      c.query('INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, $3)', [
        agent,
        other,
        'active',
      ]),
    );
  });

  it('reports unknown senders as unlinked', async () => {
    const res = await handlers.resolveChannelSender(
      { kind: 'slack', externalUserId: `none-${ext}`, conversationKey: 'c' } as never,
      gw,
    );
    expect(res.linked).toBe(false);
  });

  it('create → preview → confirm → resolve; reused code rejected', async () => {
    const created = await handlers.createLinkCode(
      { kind: 'slack', externalUserId: ext, display: 'D', address: '' } as never,
      gw,
    );
    const preview = await handlers.previewLinkCode({ code: created.code } as never, api);
    expect(preview.kind).toBe('slack');
    const req = { userId: user, code: created.code } as never;
    const confirmed = await handlers.confirmLinkCode(req, api);
    expect(confirmed.identity?.isDefaultNotify).toBe(true);
    expect(await codeOf(later(() => handlers.confirmLinkCode(req, api)))).toBe(
      Code.FailedPrecondition,
    );
    const res = await handlers.resolveChannelSender(
      { kind: 'slack', externalUserId: ext, conversationKey: 'c' } as never,
      gw,
    );
    expect(res).toMatchObject({ linked: true, userId: user });
  });

  it('rejects expired codes', async () => {
    const created = await handlers.createLinkCode(
      { kind: 'sms', externalUserId: `x${ext}`, display: '', address: '' } as never,
      gw,
    );
    await pool.query(
      "UPDATE registry.channel_link_code SET expires_at = now() - interval '1 second' WHERE code_hash = $1",
      [hashLinkCode(created.code ?? '')],
    );
    const call = (): unknown => handlers.previewLinkCode({ code: created.code } as never, api);
    expect(await codeOf(later(call))).toBe(Code.FailedPrecondition);
  });

  it('rejects prefs for a foreign agent', async () => {
    const call = (): unknown =>
      handlers.getAgentNotificationPrefs({ userId: user, agentId: agent } as never, api);
    expect(await codeOf(later(call))).toBe(Code.NotFound);
  });
});
