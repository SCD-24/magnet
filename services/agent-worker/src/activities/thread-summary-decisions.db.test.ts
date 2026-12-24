import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createActivities } from './index.js';
import type { ActivityDeps } from './index.js';
import { textRes } from './step-harness.js';

const dbUrl = process.env['DATABASE_URL'] ?? '';
const RECORD_TEXT = 'DECISION-RECORD-TEXT-NOT-FOR-THE-SUMMARY';

describe.skipIf(!dbUrl)('compaction and decision records (integration)', () => {
  const admin = new pg.Pool({ connectionString: dbUrl });
  const worker = new pg.Pool({ connectionString: dbUrl });
  worker.on('connect', (c) => {
    void c.query('SET ROLE agent_worker_writer');
  });
  afterAll(async () => {
    await worker.end();
    await admin.end();
  });

  const dump = (userId: string) =>
    withUserContext(admin, userId, (c) =>
      c.query(
        'SELECT id, thread_id, text, taint, source, created_at FROM runtime.decision_record ORDER BY id',
      ),
    ).then((r) => r.rows);

  it('leaves the records unchanged and out of the summariser input', async () => {
    const [userId, agentId, threadId] = [ulid(), ulid(), ulid()];
    await withUserContext(admin, userId, async (c) => {
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [userId, userId]);
      await c.query(
        `INSERT INTO registry.agent (id, owner_id, status, active_definition_version)
         VALUES ($1, $2, 'active', 1)`,
        [agentId, userId],
      );
      await c.query(
        `INSERT INTO registry.agent_definition (agent_id, version, spec) VALUES ($1, 1, $2)`,
        [agentId, { model_class: 'triage', model: { provider: 'openai', id: 'gpt-x' } }],
      );
      await c.query(
        `INSERT INTO history.interaction_turn
           (id, user_id, thread_id, agent_id, role, content, created_at, taint, taint_complete)
         VALUES ($1, $2, $3, $4, 'user', 'hello there', '2026-01-01T00:00:01Z', '{}', true)`,
        [ulid(), userId, threadId, agentId],
      );
      await c.query('SET LOCAL ROLE agent_worker_decision');
      await c.query(
        `INSERT INTO runtime.decision_record (id, user_id, thread_id, agent_id, text, taint)
         VALUES ($1, $2, $3, $4, $5, '{web}')`,
        [ulid(), userId, threadId, agentId, RECORD_TEXT],
      );
    });
    const before = await dump(userId);
    expect(before).toHaveLength(1);
    const generate = vi.fn<ActivityDeps['model']['generate']>(() =>
      Promise.resolve(textRes('next')),
    );
    const acts = createActivities({ pool: worker, model: { generate } });
    await acts.summariseThread({ userId, agentId, threadId });
    const sent = JSON.stringify(generate.mock.calls[0]?.[0]);
    expect(sent).toContain('hello there');
    expect(sent).not.toContain(RECORD_TEXT);
    expect(await dump(userId)).toEqual(before);
  });
});
