import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, describe, expect, it } from 'vitest';
import { withUserContext } from '@magnet/db';
import { runWorkItemCall } from './executor.js';
import type { WorkItemStep } from './executor.js';

const dbUrl = process.env['DATABASE_URL'] ?? '';
const USER_SQL = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';
const AGENT_SQL = `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`;
const HANDLE_SQL = `INSERT INTO registry.handle (handle, agent_id, owner_id, state)
  VALUES ($1, $2, $3, 'active')`;
const TASK_SQL = `INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth)
  VALUES ($1, $2, $3, 'normal', 0)`;
/** MIGRATION_LOCK_KEY of packages/db/src/migrate.ts. */
const MIGRATION_LOCK_KEY = 7_421_001;

type Json = Record<string, unknown>;

describe.skipIf(!dbUrl)('runWorkItemCall (integration)', () => {
  const admin = new pg.Pool({ connectionString: dbUrl });
  // The worker's own role cannot run the work-item functions; the executor switches role itself.
  const worker = new pg.Pool({ connectionString: dbUrl });
  worker.on('connect', (c) => void c.query('SET ROLE agent_worker_writer'));
  afterAll(async () => {
    await Promise.all([worker.end(), admin.end()]);
  });

  /** Two agents of a fresh tenant, each with a handle and a task. */
  async function seed() {
    const [user, lead, peer, leadTask, peerTask] = [ulid(), ulid(), ulid(), ulid(), ulid()];
    const handles = {
      lead: `@lead-${lead.slice(-8).toLowerCase()}`,
      peer: `@peer-${peer.slice(-8).toLowerCase()}`,
    };
    await withUserContext(admin, user, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
      await c.query(USER_SQL, [user, `wi-${user}`]);
      for (const [agent, handle] of [
        [lead, handles.lead],
        [peer, handles.peer],
      ] as const) {
        await c.query(AGENT_SQL, [agent, user]);
        await c.query(HANDLE_SQL, [handle, agent, user]);
      }
      await c.query(TASK_SQL, [leadTask, lead, user]);
      await c.query(TASK_SQL, [peerTask, peer, user]);
    });
    const step = (agentId: string, taskId: string, taint?: string[]): WorkItemStep => ({
      ...{ pool: worker, userId: user, agentId, taskId },
      ...(taint === undefined ? {} : { taint }),
    });
    return {
      handles,
      ids: { lead, peer },
      as: {
        lead: step(lead, leadTask),
        peer: step(peer, peerTask),
        taintedLead: step(lead, leadTask, ['web']),
      },
    };
  }

  async function run(step: WorkItemStep, action: string, input: Json) {
    const lock = await admin.connect();
    await lock.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    try {
      const out = await runWorkItemCall(step, {
        toolUseId: ulid(),
        modelName: `work_item__${action}`,
        action,
        input,
      });
      const text = String(out.result.content);
      const body = out.result.isError ? text : (JSON.parse(text.split('\n')[1] ?? '{}') as Json);
      return { ...out.result, body };
    } finally {
      await lock.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
      lock.release();
    }
  }

  it('creates, hands off by handle, and names agents by handle in the results', async () => {
    const s = await seed();
    const created = await run(s.as.lead, 'create', { title: 'Fix the parser' });
    expect(created.isError).toBe(false);
    const item = (created.body as { item: { id: string; owner_agent_id: string } }).item;
    expect(item.owner_agent_id).toBe(s.ids.lead);
    expect(created.body).toMatchObject({ item: { owner_agent_handle: s.handles.lead } });
    const handed = await run(s.as.lead, 'handoff', {
      item: item.id,
      agent: s.handles.peer.toUpperCase(),
    });
    expect(handed.isError).toBe(false);
    const shown = await run(s.as.peer, 'show', { item: item.id });
    expect(shown.taint).toEqual(['web']);
    expect(shown.body).toMatchObject({
      item: { owner_agent_handle: s.handles.peer, assigner_agent_handle: s.handles.lead },
    });
  });

  it('refuses an unknown handle and a handle of another tenant, and writes nothing', async () => {
    const s = await seed();
    const other = await seed();
    const { item } = (await run(s.as.lead, 'create', { title: 't' })).body as {
      item: { id: string };
    };
    for (const agent of ['@nobody-here', other.handles.peer]) {
      const out = await run(s.as.lead, 'handoff', { item: item.id, agent });
      expect(out).toMatchObject({ isError: true });
      expect(String(out.body)).toContain('work_item_agent_unknown');
    }
    const shown = await run(s.as.lead, 'show', { item: item.id });
    expect(shown.body).toMatchObject({ item: { owner_agent_id: s.ids.lead } });
  });

  it('records the worker taint on the item, never one the caller supplies', async () => {
    const s = await seed();
    const clean = await run(s.as.lead, 'create', { title: 'clean' });
    expect(clean.body).toMatchObject({ item: { tainted: false } });
    expect(clean.taint).toBeUndefined();
    const dirty = await run(s.as.taintedLead, 'create', { title: 'dirty' });
    expect(dirty.body).toMatchObject({ item: { tainted: true } });
    expect(dirty.taint).toEqual(['web']);
    const forged = await run(s.as.lead, 'create', { title: 'forged', tainted: true });
    expect(forged).toMatchObject({ isError: true });
  });

  it('refuses what the store refuses, with its code, and does not reach an item of another agent', async () => {
    const s = await seed();
    const { item } = (await run(s.as.lead, 'create', { title: 't' })).body as {
      item: { id: string };
    };
    const stranger = await run(s.as.peer, 'show', { item: item.id });
    expect(String(stranger.body)).toContain('work_item_not_found');
    const stale = await run(s.as.lead, 'state', {
      item: item.id,
      to: 'in_progress',
      expect_rev: 99,
    });
    expect(stale.isError).toBe(true);
    expect(String(stale.body)).toContain('work_item_refused: work_item_rev_mismatch (');
  });
});
