import { Code, ConnectError } from '@connectrpc/connect';
import { spiffeId } from '@magnet/service-kit';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { CHANNEL_LINKS_ALLOWED_CALLERS, createChannelLinksHandlers } from './channel-links.js';
import {
  CODE_ALPHABET,
  CODE_LENGTH,
  generateLinkCode,
  hashLinkCode,
} from './channel-links-store.js';
import { validatePrefs } from './channel-prefs.js';
import { codeOf, ctxFor, later, unique } from './test-support.js';

const SAMPLES = 50;

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const handlers = createChannelLinksHandlers(pool);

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
