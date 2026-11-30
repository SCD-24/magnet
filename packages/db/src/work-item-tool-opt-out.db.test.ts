import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { dbUrl, randomUlid, reapplyMigrationSql } from './__fixtures__/db.js';
import { planTx } from './__fixtures__/plan.js';
import {
  OTHER_USER,
  OWNER,
  PEER,
  USER,
  adminRows,
  callWork,
  createItem,
  expectWorkRefused,
  ownerRows,
  registerAll,
  taskOf,
} from './__fixtures__/work-item-fn.js';
import { migrationsDir } from './migrate.js';

const BACKFILL = readFileSync(resolve(migrationsDir, '0284_work_item_tool_backfill.sql'), 'utf8');
const SPEC = { instructions: 'Do the work.', model_class: 'coordinator', tools: [] };
const EVENTS =
  "SELECT payload FROM event_log.event WHERE type = 'work_item.transitioned' ORDER BY id";

/** Gives `agent` of `user` an active definition without any tool (an agent made before work_item was a default). */
async function define(c: pg.Client, agent: string, user: string): Promise<void> {
  await adminRows(
    c,
    'INSERT INTO registry.agent_definition (agent_id, version, spec) VALUES ($1, 1, $2)',
    [agent, JSON.stringify(SPEC)],
    user,
  );
  await adminRows(
    c,
    'UPDATE registry.agent SET active_definition_version = 1 WHERE id = $1',
    [agent],
    user,
  );
}

/** The tools of the agent's active definition, as the registry reports them to the runtime. */
async function toolsOf(c: pg.Client, agent: string, user: string): Promise<string[]> {
  const rows = await adminRows<{ tool_id: string }>(
    c,
    `SELECT t->>'tool_id' AS tool_id
       FROM registry.agent a
       JOIN registry.agent_definition d ON d.agent_id = a.id AND d.version = a.active_definition_version
       CROSS JOIN LATERAL jsonb_array_elements(coalesce(d.spec->'tools', '[]'::jsonb)) t
      WHERE a.id = $1`,
    [agent],
    user,
  );
  return rows.map((r) => r.tool_id);
}

describe.skipIf(!dbUrl)('work_item without the tool, and across tenants (WP6, integration)', () => {
  it('an agent without the work_item tool or grant can still be named as waiting_on and as handoff target', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      await define(c, PEER, USER);
      expect(await toolsOf(c, PEER, USER)).toEqual([]);
      expect(
        await adminRows(c, 'SELECT 1 FROM policy."grant" WHERE agent_id = $1', [PEER]),
      ).toEqual([]);
      const { id, task } = await createItem(c);
      const waited = await callWork(c, 'state', task, {
        item: id,
        to: 'waiting',
        waiting_on: PEER,
      });
      expect(waited.item).toMatchObject({ state: 'waiting', waiting_on_agent_id: PEER });
      await callWork(c, 'handoff', task, { item: id, agent: PEER });
      const events = (await adminRows(c, EVENTS)).map(
        (e) => e['payload'] as Record<string, unknown>,
      );
      // The platform wakes it: the subscriber (agent-runtime) is what skips it, not the function.
      const toPeer = events.filter((e) => JSON.stringify(e['recipientAgentIds']) === `["${PEER}"]`);
      expect(toPeer).toHaveLength(2);
    });
  });

  it('a backfilled agent cannot hand an item to, or wait on, an agent of another tenant', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const foreign = randomUlid();
      await adminRows(
        c,
        `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`,
        [foreign, OTHER_USER],
        OTHER_USER,
      );
      await define(c, OWNER, USER);
      await define(c, foreign, OTHER_USER);
      await reapplyMigrationSql(c, BACKFILL);
      // Both were backfilled, each in its own tenant.
      expect(await toolsOf(c, OWNER, USER)).toEqual(['work_item']);
      expect(await toolsOf(c, foreign, OTHER_USER)).toEqual(['work_item']);
      const grants = await adminRows<{ user_id: string }>(
        c,
        `SELECT user_id FROM policy."grant" WHERE agent_id = $1 AND tool_id = 'work_item'`,
        [foreign],
        OTHER_USER,
      );
      expect(grants).toEqual([{ user_id: OTHER_USER }]);

      const { id, task } = await createItem(c);
      await expectWorkRefused(
        c,
        { fn: 'handoff', taskId: task, args: { item: id, agent: foreign } },
        'work_item_agent_unknown',
      );
      await expectWorkRefused(
        c,
        { fn: 'state', taskId: task, args: { item: id, to: 'waiting', waiting_on: foreign } },
        'work_item_agent_unknown',
      );
      await expectWorkRefused(
        c,
        { fn: 'state', taskId: task, args: { item: id, to: 'blocked', waiting_on: foreign } },
        'work_item_agent_unknown',
      );
      // Nothing moved, no access row for the foreign agent, no event addressed to it.
      const [row] = await ownerRows(
        c,
        'SELECT owner_agent_id, state, rev FROM runtime.work_item WHERE id = $1',
        [id],
      );
      expect(row).toMatchObject({ owner_agent_id: OWNER, state: 'open', rev: 1 });
      expect(await ownerRows(c, 'SELECT agent_id FROM runtime.work_item_access')).toEqual([]);
      const payloads = JSON.stringify(await adminRows(c, EVENTS));
      expect(payloads).not.toContain(foreign);

      // And the other way round: the foreign agent cannot reach the item of this tenant.
      const theirs = await taskOf(c, foreign, { user: OTHER_USER });
      await expectWorkRefused(
        c,
        { fn: 'show', taskId: theirs, args: { item: id } },
        'work_item_not_found',
        { user: OTHER_USER },
      );
      await expectWorkRefused(
        c,
        { fn: 'handoff', taskId: theirs, args: { item: id, agent: OWNER } },
        'work_item_not_found',
        { user: OTHER_USER },
      );
    });
  });
});
