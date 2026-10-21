import { Code } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createChannelLinksHandlers } from './channel-links.js';
import { hashLinkCode } from './channel-links-store.js';
import { codeOf, ctxFor, later, unique } from './test-support.js';

const hasDb = Boolean(process.env.DATABASE_URL);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const handlers = createChannelLinksHandlers(pool);

afterAll(async () => {
  await pool.end();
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
