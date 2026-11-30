import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createActivities } from './index.js';
import type { ActivityDeps } from './index.js';
import { textRes } from './step-harness.js';

const dbUrl = process.env['DATABASE_URL'] ?? '';

// Skipped without DATABASE_URL: these tests need a migrated Postgres.
describe.skipIf(!process.env['DATABASE_URL'])('summariseThread (integration)', () => {
  const admin = new pg.Pool({ connectionString: dbUrl });
  const worker = new pg.Pool({ connectionString: dbUrl });
  worker.on('connect', (c) => {
    void c.query('SET ROLE agent_worker_writer');
  });
  afterAll(async () => {
    await worker.end();
    await admin.end();
  });

  /** A user and agent with a pinned model; a thread forked from a parent, with an older summary. */
  async function seed() {
    const [userId, agentId, threadId, parent] = [ulid(), ulid(), ulid(), ulid()];
    const turn = (thread: string, second: number, content: string, by = agentId) => [
      ...[ulid(), userId, thread, by, content],
      `2026-01-01T00:00:0${String(second)}.000400Z`,
    ];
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
        `INSERT INTO runtime.thread_state (thread_id, user_id, agent_id, summary, summary_until,
           parent_thread_id, parent_cutoff_at)
         VALUES ($1, $2, $3, 'recap', '2026-01-01T00:00:02Z', $4, '2026-01-01T00:00:03Z')`,
        [threadId, userId, agentId, parent],
      );
      const rows = [
        turn(parent, 1, 'covered'),
        turn(parent, 3, 'parent'),
        turn(parent, 4, 'after the fork'),
        turn(parent, 3, 'other agent in parent', ulid()),
        turn(threadId, 5, 'own'),
        turn(threadId, 6, 'other member', ulid()),
      ];
      for (const row of rows) {
        await c.query(
          `INSERT INTO history.interaction_turn
             (id, user_id, thread_id, agent_id, role, content, created_at)
           VALUES ($1, $2, $3, $4, 'user', $5, $6)`,
          row,
        );
      }
    });
    return { userId, agentId, threadId };
  }

  it('reads the summary, fork and pinned model as the worker role and records the spend', async () => {
    const ids = await seed();
    const generate = vi.fn<ActivityDeps['model']['generate']>(() =>
      Promise.resolve(textRes('next')),
    );
    const acts = createActivities({ pool: worker, model: { generate } });
    await expect(acts.summariseThread(ids)).resolves.toEqual({
      summary: 'next',
      summaryUntil: '2026-01-01T00:00:06.000Z',
      turnCount: 3,
    });
    const req = generate.mock.calls[0]?.[0];
    expect(req).toMatchObject({ provider: 'openai', model: 'gpt-x' });
    const text = req?.messages[0]?.text ?? '';
    expect(text).toContain('recap');
    for (const kept of ['parent', 'own', 'other member']) expect(text).toContain(`\n${kept}\n`);
    for (const left of ['covered', 'after the fork', 'other agent in parent']) {
      expect(text).not.toContain(left);
    }
    const spend = await withUserContext(admin, ids.userId, (c) =>
      c.query(`SELECT task_id FROM event_log.event WHERE agent_id = $1`, [ids.agentId]),
    );
    expect(spend.rows).toEqual([{ task_id: null }]);
  });

  it("returns no pinned model for another user's agent", async () => {
    const ids = await seed();
    const found = await withUserContext(worker, ulid(), (c) =>
      c.query('SELECT * FROM registry.agent_pinned_model($1)', [ids.agentId]),
    );
    expect(found.rows).toEqual([]);
  });
});
