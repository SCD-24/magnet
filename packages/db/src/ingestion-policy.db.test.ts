import pg from 'pg';
import { describe, it } from 'vitest';
import {
  A,
  PG_INSUFFICIENT_PRIVILEGE,
  asTenant,
  dbUrl,
  expectDenied,
  inTx,
  randomUlid,
} from './__fixtures__/db.js';

const EVENT_SQL = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, $4, now(), $5, $6, $7)`;
const GRANT_SQL = `INSERT INTO policy."grant" (agent_id, tool_id, mode, limits, user_id)
  VALUES ($1, 'files', $2, $3::jsonb, $4)`;
/** Every source event-ingestion writes: WEB_SOURCE and each channel kind. */
const SOURCES = ['web-app', 'slack', 'teams', 'email', 'sms'];

interface EventShape {
  agentId: string | null;
  taskId: string | null;
  type: string;
  source: string;
  trust: string;
}

const ALLOWED: EventShape = {
  agentId: null,
  taskId: null,
  type: 'message.received',
  source: 'web-app',
  trust: 'user',
};

const eventParams = (e: EventShape): unknown[] => [
  randomUlid(),
  e.agentId,
  e.taskId,
  e.type,
  A,
  e.source,
  e.trust,
];

async function asRole(c: pg.Client, role: string): Promise<void> {
  await asTenant(c, A);
  await c.query(`SET LOCAL ROLE ${role}`);
}

describe.skipIf(!dbUrl)('ingestion and grant insert policies 0112 (integration)', () => {
  it('lets event_ingestion_writer append a user message.received from each source', async () => {
    await inTx(async (c) => {
      await asRole(c, 'event_ingestion_writer');
      for (const source of SOURCES) await c.query(EVENT_SQL, eventParams({ ...ALLOWED, source }));
    });
  });

  it.each<[string, Partial<EventShape>]>([
    ['another type', { type: 'step.model_call' }],
    ['another trust', { trust: 'untrusted' }],
    ['another source', { source: 'forged' }],
    ['an agent id', { agentId: randomUlid() }],
    ['a task id', { taskId: randomUlid() }],
  ])('refuses an event_ingestion_writer row with %s', async (_, change) => {
    await inTx(async (c) => {
      await asRole(c, 'event_ingestion_writer');
      const params = eventParams({ ...ALLOWED, ...change });
      await expectDenied(c, EVENT_SQL, params, PG_INSUFFICIENT_PRIVILEGE);
    });
  });

  it('lets registry_service insert only an allow grant without limits', async () => {
    await inTx(async (c) => {
      await asRole(c, 'registry_service');
      const denied = (mode: string, limits: string | null) =>
        expectDenied(c, GRANT_SQL, [randomUlid(), mode, limits, A], PG_INSUFFICIENT_PRIVILEGE);
      await denied('approve', null);
      await denied('deny', null);
      await denied('allow', '{"maxCalls":1}');
      await c.query(GRANT_SQL, [randomUlid(), 'allow', null, A]);
    });
  });
});
