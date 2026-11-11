/**
 * POST /v1/messages into a room: an archived room is refused (409) and a target agent must be a
 * member (400). Runs as `event_ingestion_writer` so the 0032 grants and row-level security apply.
 * Needs a Postgres (`DATABASE_URL`, migrated); skipped cleanly without it.
 */
import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate, withUserContext } from '@magnet/db';
import { createLogger } from '@magnet/service-kit';
import { listenEphemeral } from '@magnet/service-kit/testing';
import pg from 'pg';
import { ulid } from 'ulid';
import { createMessagesHandler } from './messages.js';

const databaseUrl = process.env.DATABASE_URL;
const userId = ulid();
const otherUserId = ulid();
const memberAgent = ulid();
const outsiderAgent = ulid();
const otherUsersAgent = ulid();
const activeRoom = ulid();
const archivedRoom = ulid();
const otherUsersRoom = ulid();

describe.skipIf(databaseUrl === undefined)('POST /v1/messages to a room (db)', () => {
  const admin = new pg.Pool({ connectionString: databaseUrl });
  const pool = new pg.Pool({ connectionString: databaseUrl });
  pool.on('connect', (c) => void c.query('SET ROLE event_ingestion_writer'));
  let baseUrl: string;
  let stopServer: () => Promise<void>;

  beforeAll(async () => {
    await migrate(databaseUrl ?? '');
    const agent = (id: string, owner: string): string =>
      `INSERT INTO registry.agent (id, owner_id, status) VALUES ('${id}', '${owner}', 'active')`;
    const room = (id: string, owner: string, archived: boolean): string =>
      `INSERT INTO runtime.room (id, user_id, title, archived_at)
       VALUES ('${id}', '${owner}', 'r', ${archived ? 'now()' : 'NULL'})`;
    const member = (id: string, agentId: string, owner: string): string =>
      `INSERT INTO runtime.room_member (room_id, user_id, agent_id) VALUES ('${id}', '${owner}', '${agentId}')`;
    for (const owner of [userId, otherUserId]) {
      await withUserContext(admin, owner, (c) =>
        c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [owner, owner]),
      );
    }
    await withUserContext(admin, userId, async (c) => {
      await c.query(agent(memberAgent, userId));
      await c.query(agent(outsiderAgent, userId));
      await c.query(room(activeRoom, userId, false));
      await c.query(room(archivedRoom, userId, true));
      await c.query(member(activeRoom, memberAgent, userId));
      await c.query(member(archivedRoom, memberAgent, userId));
    });
    await withUserContext(admin, otherUserId, async (c) => {
      await c.query(agent(otherUsersAgent, otherUserId));
      await c.query(room(otherUsersRoom, otherUserId, true));
      await c.query(member(otherUsersRoom, otherUsersAgent, otherUserId));
    });
    const deps = {
      verifier: {
        verify: () =>
          Promise.resolve({
            issuer: 'i',
            subject: 's',
            preferredUsername: 'u',
            emailVerified: false,
          }),
      },
      users: { resolveUser: () => Promise.resolve({ userId, status: 'approved' }) },
      pool,
      webOrigin: 'http://web.test',
      logger: createLogger('test', 'silent'),
    };
    const listening = await listenEphemeral(createServer(createMessagesHandler(deps)));
    baseUrl = listening.url;
    stopServer = listening.close;
  });
  afterAll(async () => {
    await stopServer();
    await Promise.all([admin.end(), pool.end()]);
  });

  const post = async (
    body: Record<string, unknown>,
  ): Promise<{ status: number; code?: string }> => {
    const res = await fetch(`${baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer good' },
      body: JSON.stringify(body),
    });
    const json = (await res.json()) as { code?: string };
    return { status: res.status, ...(json.code === undefined ? {} : { code: json.code }) };
  };

  it('accepts a message to an active room, with or without a member target', async () => {
    expect((await post({ threadId: activeRoom, text: 'hi' })).status).toBe(202);
    const targeted = { threadId: activeRoom, text: 'hi', targetAgentId: memberAgent };
    expect((await post(targeted)).status).toBe(202);
  });

  it('refuses an archived room with 409 room_archived', async () => {
    const res = await post({ threadId: archivedRoom, text: 'hi' });
    expect(res).toEqual({ status: 409, code: 'room_archived' });
    const targeted = { threadId: archivedRoom, text: 'hi', targetAgentId: memberAgent };
    expect((await post(targeted)).status).toBe(409);
  });

  it('refuses a target agent that is not a member with 400', async () => {
    for (const targetAgentId of [outsiderAgent, otherUsersAgent]) {
      const res = await post({ threadId: activeRoom, text: 'hi', targetAgentId });
      expect(res.status).toBe(400);
      expect(res.code).toBe('invalid_target_agent');
    }
  });

  it("treats a non-room thread, and another user's room, as an ordinary thread", async () => {
    const plain = { threadId: ulid(), text: 'hi', targetAgentId: outsiderAgent };
    expect((await post(plain)).status).toBe(202);
    expect((await post({ threadId: otherUsersRoom, text: 'hi' })).status).toBe(202);
  });
});
