import type pg from 'pg';
import { expect } from 'vitest';
import { fixture, randomUlid } from './db.js';
import { asOwner, asRole, seedTask } from './plan.js';

export const WORK_ROLE = 'agent_worker_work_item';
export const WORK_REFUSAL_STATE = 'P0001';
export const USER = fixture('WF0');
export const OTHER_USER = fixture('WF9');
export const OWNER = fixture('WFA');
export const ASSIGNER = fixture('WFB');
export const PEER = fixture('WFC');
export const OUTSIDER = fixture('WFD');
const SHA_LENGTH = 40;
export const SHA_A = 'a'.repeat(SHA_LENGTH);
export const SHA_B = 'b'.repeat(SHA_LENGTH);
export const REF_A = { kind: 'git_commit', value: SHA_A };
export const REF_B = { kind: 'git_commit', value: SHA_B };

export type WorkFn = 'create' | 'show' | 'list' | 'fact' | 'state' | 'handoff' | 'update';
export type WorkArgs = Record<string, unknown>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = any;

export async function registerAll(c: pg.Client): Promise<void> {
  for (const user of [USER, OTHER_USER]) {
    await c.query('RESET ROLE');
    await c.query("SELECT set_config('app.user_id', $1, true)", [user]);
    await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
      user,
      `wf-${user}`,
    ]);
  }
  await c.query("SELECT set_config('app.user_id', $1, true)", [USER]);
  for (const agent of [OWNER, ASSIGNER, PEER, OUTSIDER]) {
    await c.query(`INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`, [
      agent,
      USER,
    ]);
  }
}

export async function taskOf(
  c: pg.Client,
  agent: string,
  opts: { user?: string; thread?: string; taint?: string[] } = {},
): Promise<string> {
  const user = opts.user ?? USER;
  const id = await seedTask(c, user, agent, opts.taint ?? []);
  if (opts.thread !== undefined) {
    const event = randomUlid();
    await c.query('RESET ROLE');
    await c.query("SELECT set_config('app.user_id', $1, true)", [user]);
    await c.query(
      `INSERT INTO event_log.event (id, user_id, type, payload, occurred_at, source, trust)
       VALUES ($1, $2, 'message.received', $3::jsonb, now(), 'test', 'user')`,
      [event, user, JSON.stringify({ threadId: opts.thread })],
    );
    await asOwner(c, user, 'UPDATE runtime.task SET source_event_id = $2 WHERE id = $1', [
      id,
      event,
    ]);
  }
  return id;
}

export async function callWork(
  c: pg.Client,
  fn: WorkFn,
  taskId: string,
  args: WorkArgs,
  opts: { tainted?: boolean; user?: string } = {},
): Promise<Json> {
  await asRole(c, WORK_ROLE, opts.user ?? USER);
  const res = await c.query<{ r: Json }>(`SELECT runtime.work_item_${fn}($1, $2::jsonb, $3) AS r`, [
    taskId,
    JSON.stringify(args),
    opts.tainted ?? false,
  ]);
  return res.rows[0]?.r;
}

export async function expectWorkRefused(
  c: pg.Client,
  call: { fn: WorkFn; taskId: string; args: WorkArgs },
  code: string,
  opts: { tainted?: boolean; user?: string } = {},
): Promise<void> {
  await c.query('SAVEPOINT work_refused');
  await expect(callWork(c, call.fn, call.taskId, call.args, opts)).rejects.toMatchObject({
    code: WORK_REFUSAL_STATE,
    message: code,
  });
  await c.query('ROLLBACK TO work_refused');
}

export async function ownerRows<T extends pg.QueryResultRow = Record<string, Json>>(
  c: pg.Client,
  sql: string,
  params: unknown[] = [],
  user = USER,
): Promise<T[]> {
  return asOwner<T>(c, user, sql, params);
}

export async function adminRows<T extends pg.QueryResultRow = Record<string, Json>>(
  c: pg.Client,
  sql: string,
  params: unknown[] = [],
  user = USER,
): Promise<T[]> {
  await c.query('RESET ROLE');
  await c.query("SELECT set_config('app.user_id', $1, true)", [user]);
  return (await c.query<T>(sql, params)).rows;
}

export async function createItem(
  c: pg.Client,
  agent = OWNER,
  args: WorkArgs = { title: 'Fix the parser' },
): Promise<{ id: string; task: string }> {
  const task = await taskOf(c, agent);
  const res = await callWork(c, 'create', task, args);
  return { id: res.item.id as string, task };
}

export async function grantAccess(c: pg.Client, item: string, agent: string): Promise<void> {
  await ownerRows(
    c,
    `INSERT INTO runtime.work_item_access (item_id, user_id, agent_id, via)
     VALUES ($1, $2, $3, 'handoff')`,
    [item, USER, agent],
  );
}

export async function setItem(c: pg.Client, item: string, set: string): Promise<void> {
  await ownerRows(c, `UPDATE runtime.work_item SET ${set} WHERE id = $1`, [item]);
}
