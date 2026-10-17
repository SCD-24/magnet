import type { Client } from '@connectrpc/connect';
import { AgentMessageItem } from '@magnet/api-contract';
import { loadAgentMessagesFixture } from '@magnet/api-contract/fixtures';
import { createPool } from '@magnet/db';
import type { Agents } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRoutes } from './routes.js';
import {
  insertAgentMessage,
  insertAgentPair,
  insertMessage,
  stubAgents,
  stubDirectory,
  stubVerifier,
} from './test-helpers.js';

const databaseUrl = process.env.DATABASE_URL;
const USER_A = ulid();
const USER_B = ulid();
const SECRET = 'top secret agent text';

interface Page {
  events: { id: string; type: string; text?: string }[];
  nextAfter: string | null;
}

describe('agent_message contract fixtures', () => {
  it('parse as the item shape platform-api returns', () => {
    const item = loadAgentMessagesFixture('history-item.json');
    expect(Object.keys(item).sort()).toEqual(
      [
        'type',
        'id',
        'thread_id',
        'sender_agent_id',
        'recipient_agent_id',
        'correlation_id',
        'hop',
        'text',
        'created_at',
      ].sort(),
    );
  });
});

describe.skipIf(databaseUrl === undefined)(
  'agent messages in thread history (requires DATABASE_URL)',
  () => {
    const admin = createPool(databaseUrl ?? '');
    // Reads run as platform_api_reader, so the 0025 column grant and RLS are exercised for real.
    const reader = createPool(databaseUrl ?? '');
    reader.on('connect', (c) => void c.query('SET ROLE platform_api_reader'));
    let server: HttpServer;
    let base: string;
    let agentsA: { senderAgentId: string; recipientAgentId: string };

    const get = (path: string, user = 'a'): Promise<Response> =>
      fetch(`${base}${path}`, { headers: { authorization: `Bearer good-${user}` } });
    const page = async (path: string, user = 'a'): Promise<Page> =>
      (await (await get(path, user)).json()) as Page;

    beforeAll(async () => {
      agentsA = await insertAgentPair(admin, USER_A);
      await insertAgentPair(admin, USER_B);
      server = await startHttpServer({
        service: 'platform-api',
        port: 0,
        host: '127.0.0.1',
        logger: createLogger('test', 'silent'),
        handler: createRoutes({
          verifier: stubVerifier,
          userDirectory: stubDirectory({ a: USER_A, b: USER_B }, USER_A),
          agents: stubAgents(() => ({})) as Client<typeof Agents>,
          pool: reader,
          webOrigin: 'https://app.example',
        }),
      });
      base = `http://127.0.0.1:${server.port}`;
    });

    afterAll(async () => {
      await server.close();
      await reader.end();
      await admin.end();
    });

    const seed = (threadId: string, text = SECRET): ReturnType<typeof insertAgentMessage> =>
      insertAgentMessage(admin, { userId: USER_A, threadId, text, ...agentsA });

    it('interleaves agent messages with other events in event-id order', async () => {
      const threadId = ulid();
      const first = await insertMessage(admin, USER_A, threadId);
      const second = await seed(threadId);
      const third = await insertMessage(admin, USER_A, threadId);
      const body = await page(`/v1/threads/${threadId}/events`);
      expect(body.events.map((e) => e.id)).toEqual([first, second.eventId, third]);
      expect(body.events.map((e) => e.type)).toEqual([
        'message.received',
        'agent_message',
        'message.received',
      ]);
      expect(body.nextAfter).toBeNull();
      const item = AgentMessageItem.parse(body.events[1]);
      expect(item).toEqual({
        type: 'agent_message',
        id: second.eventId,
        thread_id: threadId,
        sender_agent_id: agentsA.senderAgentId,
        recipient_agent_id: agentsA.recipientAgentId,
        correlation_id: threadId,
        hop: 1,
        text: SECRET,
        created_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/) as string,
      });
    });

    it('keeps a stable nextAfter cursor across pages', async () => {
      const threadId = ulid();
      const ids = [
        await insertMessage(admin, USER_A, threadId),
        (await seed(threadId)).eventId,
        await insertMessage(admin, USER_A, threadId),
        (await seed(threadId)).eventId,
      ];
      const seen: string[] = [];
      let after: string | null = null;
      for (let i = 0; i < ids.length + 1; i += 1) {
        const q: string = after === null ? '' : `&after=${after}`;
        const p = await page(`/v1/threads/${threadId}/events?limit=1${q}`);
        seen.push(...p.events.map((e) => e.id));
        if (p.nextAfter === null) break;
        expect(p.nextAfter).toBe(p.events[0]?.id);
        after = p.nextAfter;
      }
      expect(seen).toEqual(ids);
    });

    it('never returns another tenant its messages or their text', async () => {
      const threadId = ulid();
      await seed(threadId);
      const res = await get(`/v1/threads/${threadId}/events`, 'b');
      const raw = await res.text();
      expect(JSON.parse(raw)).toEqual({ events: [], nextAfter: null });
      expect(raw).not.toContain(SECRET);
    });

    it('omits an agent.message event whose message row is not visible', async () => {
      const threadId = ulid();
      await insertAgentMessage(admin, {
        userId: USER_A,
        threadId,
        text: SECRET,
        eventOnly: true,
        ...agentsA,
      });
      const visible = await seed(threadId);
      const body = await page(`/v1/threads/${threadId}/events`);
      expect(body.events.map((e) => e.id)).toEqual([visible.eventId]);
    });

    it('returns hostile text verbatim as JSON data', async () => {
      const threadId = ulid();
      const hostile = loadAgentMessagesFixture('history-item-hostile.json').text;
      await seed(threadId, hostile);
      const body = await page(`/v1/threads/${threadId}/events`);
      expect(body.events[0]?.text).toBe(hostile);
    });
  },
);
