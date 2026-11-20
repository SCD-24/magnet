import type pg from 'pg';
import { expect } from 'vitest';
import { asTenant, inTx, lockMigrationDdl, randomUlid } from './db.js';

/** Shared helpers for the DB-gated tests of the plan functions (0179, 0180, 0181, 0184). */

/** Role the agent worker calls the plan functions as. */
export const PLAN_ROLE = 'agent_worker_plan';
/** Owner of the plan store; the tests seed and read rows as this role. */
export const PLAN_OWNER_ROLE = 'runtime_owner';
/** SQLSTATE of a refusal raised by a plan function. */
export const PLAN_REFUSAL_STATE = 'P0001';
/** First character of a late task id: the highest a ULID may start with. */
const LATE_ID_PREFIX = '7';

/** A plan function, named without its `runtime.plan_` prefix. */
export type PlanFn =
  | 'create'
  | 'update'
  | 'task_set'
  | 'state'
  | 'note'
  | 'record_checks'
  | 'ship'
  | 'pr_report'
  | 'map'
  | 'request_review'
  | 'record_review'
  | 'finding_set';

export type PlanArgs = Record<string, unknown>;
type Row = Record<string, unknown>;

/** One task of the `plan` summary a plan function returns. */
export interface PlanTaskSummary {
  id: string;
  wave: number;
  title: string;
  status: string;
  attempts: number;
}

/** The `plan` summary a plan function returns. */
export interface PlanSummary {
  id: string;
  status: string;
  status_reason: string | null;
  question: string | null;
  repo_key: string;
  repo_label: string;
  approval_required: boolean;
  approved: boolean;
  base_ref: string | null;
  base_sha: string | null;
  branch: string | null;
  tasks: PlanTaskSummary[];
  /** True when the plan row or any of its task rows holds text from outside content. */
  tainted?: boolean;
}

const SUB_AGENT_SQL = `INSERT INTO runtime.sub_agent (id, user_id, agent_id, parent_task_id,
    root_task_id, child_task_id, depth, name, brief, tools_ceiling, status, plan_id, plan_task_id,
    review_id)
  VALUES ($1, $2, $3, $4, $4, $5, 1, 'n', 'b', '[]', 'running', $6, $7, $8)`;

/** Links of a sub-agent to the plan it works on. */
export interface SubAgentLink {
  planId?: string;
  planTaskId?: string;
  reviewId?: string;
}

/**
 * Runs `fn` in a transaction that is always rolled back and that takes the migration lock first.
 * Every test transaction that calls a plan function or touches a plan table goes through here:
 * other files re-apply the plan migrations, whose DDL takes table locks on runtime.plan and raises
 * them to ACCESS EXCLUSIVE, while a plan function here waits for a row lock on the same table. With
 * the migration lock taken before any table lock, the two run in turn and no lock cycle can form.
 * @param fn the test body
 */
export function planTx(fn: (c: pg.Client) => Promise<void>): Promise<void> {
  return inTx(async (c) => {
    await lockMigrationDdl(c);
    await fn(c);
  });
}

/**
 * Sets the tenant and switches the transaction to `role`.
 * @param c the client holding the transaction
 * @param role the role to switch to
 * @param user the tenant
 */
export async function asRole(c: pg.Client, role: string, user: string): Promise<void> {
  await asTenant(c, user);
  await c.query('RESET ROLE');
  await c.query(`SET LOCAL ROLE ${role}`);
}

/**
 * Runs one statement as the owner of the plan store under `user`.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param sql the statement
 * @param params its parameters
 * @returns the rows
 */
export async function asOwner<T extends pg.QueryResultRow = Row>(
  c: pg.Client,
  user: string,
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  await asRole(c, PLAN_OWNER_ROLE, user);
  return (await c.query<T>(sql, params)).rows;
}

/**
 * Seeds a runtime task owned by `agent`.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param agent the agent that owns the task
 * @param inheritedTaint taint labels the task starts with; none by default
 * @param opts who requested the task (NULL when absent) and whether its id sorts after every id
 *   `runtime.plan_new_id()` mints (`late`): `randomUlid()` is not time-ordered, so a task seeded
 *   later does not sort later by itself
 * @returns the task id
 */
export async function seedTask(
  c: pg.Client,
  user: string,
  agent: string,
  inheritedTaint: string[] = [],
  opts: { requestedBy?: string; late?: boolean } = {},
): Promise<string> {
  const id = opts.late ? LATE_ID_PREFIX + randomUlid().slice(1) : randomUlid();
  await asOwner(
    c,
    user,
    `INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth, inherited_taint,
       requested_by)
     VALUES ($1, $2, $3, 'normal', 0, $4, $5)`,
    [id, agent, user, inheritedTaint, opts.requestedBy ?? null],
  );
  return id;
}

/**
 * Seeds a sub-agent of `agent` with its own child task.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param agent the agent the sub-agent belongs to
 * @param link the plan, plan task and review the sub-agent works on
 * @returns the id of the sub-agent's task
 */
export async function seedSubAgent(
  c: pg.Client,
  user: string,
  agent: string,
  link: SubAgentLink = {},
): Promise<string> {
  const child = await seedTask(c, user, agent);
  const root = randomUlid();
  const links = [link.planId ?? null, link.planTaskId ?? null, link.reviewId ?? null];
  await asOwner(c, user, SUB_AGENT_SQL, [randomUlid(), user, agent, root, child, ...links]);
  return child;
}

const WORKSPACE_SQL = `INSERT INTO runtime.sub_agent (id, user_id, agent_id, parent_task_id,
    root_task_id, child_task_id, parent_sub_agent_id, depth, name, brief, tools_ceiling, status,
    plan_id, plan_task_id, review_id, isolation, workspace_path, workspace_repo, workspace_kind,
    workspace_branch, workspace_state, created_at)
  VALUES ($1, $2, $3, $4, $4, $5, $6, 1, 'n', 'b', '[]', 'completed', $7, $8, $9, 'workspace',
    $10, $11, $12, $13, $14, $15)`;

/** A plan-task sub-agent with a working folder of its own, as agent-runtime records it. */
export interface WorkspaceRow {
  planId: string;
  planTaskId: string;
  /** workspace_state; NULL for a sub-agent whose folder was never recorded. */
  state: string | null;
  /** When the row was created: inside one transaction now() does not move. */
  createdAt: string;
  /** workspace_repo; a folder workspace (kind 'folder') has none. */
  repo?: string | null;
  reviewId?: string;
  parentId?: string;
}

/**
 * Seeds a sub-agent row of `agent` with workspace columns. A row with a repository gets the
 * branch and path the VM names a sub-agent's worktree by; a folder workspace gets only a path.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param agent the agent the sub-agent belongs to
 * @param row the plan task, workspace state, creation time and links of the row
 * @returns the sub-agent id
 */
export async function seedWorkspaceSubAgent(
  c: pg.Client,
  user: string,
  agent: string,
  row: WorkspaceRow,
): Promise<string> {
  const id = randomUlid();
  const repo = row.repo === undefined ? '~/app' : row.repo;
  const name = id.toLowerCase();
  const values = [id, user, agent, randomUlid(), randomUlid(), row.parentId ?? null];
  const links = [row.planId, row.planTaskId, row.reviewId ?? null, `~/.sub-agents/${name}`, repo];
  const workspace = [repo ? 'worktree' : 'folder', repo ? `sub/${name}` : null, row.state];
  await asOwner(c, user, WORKSPACE_SQL, [...values, ...links, ...workspace, row.createdAt]);
  return id;
}

/**
 * Calls a plan function as the agent worker under `user`.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param fn the function, without its prefix
 * @param taskId the calling runtime task
 * @param args the function's p_args
 * @param tainted the function's p_tainted
 * @returns the function's jsonb result
 */
export async function callPlan<T = { plan: PlanSummary }>(
  c: pg.Client,
  user: string,
  fn: PlanFn,
  taskId: string,
  args: PlanArgs,
  tainted = false,
): Promise<T> {
  await asRole(c, PLAN_ROLE, user);
  const res = await c.query<{ r: T }>(`SELECT runtime.plan_${fn}($1, $2::jsonb, $3) AS r`, [
    taskId,
    JSON.stringify(args),
    tainted,
  ]);
  return res.rows[0]!.r;
}

/**
 * Expects a plan function to refuse the call with exactly `code`, then restores the transaction.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param call the function, the calling task and its p_args
 * @param code the plan error code
 * @param tainted the function's p_tainted
 */
export async function expectRefused(
  c: pg.Client,
  user: string,
  call: { fn: PlanFn; taskId: string; args: PlanArgs },
  code: string,
  tainted = false,
): Promise<void> {
  await c.query('SAVEPOINT plan_refused');
  await expect(callPlan(c, user, call.fn, call.taskId, call.args, tainted)).rejects.toMatchObject({
    code: PLAN_REFUSAL_STATE,
    message: code,
  });
  await c.query('ROLLBACK TO plan_refused');
}

/**
 * Calls `runtime.plan_show` as the agent worker under `user`.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param taskId the calling runtime task
 * @param args the function's p_args
 * @returns the function's jsonb result
 */
export async function showPlan<T = Row>(
  c: pg.Client,
  user: string,
  taskId: string,
  args: PlanArgs = {},
): Promise<T> {
  await asRole(c, PLAN_ROLE, user);
  const sql = 'SELECT runtime.plan_show($1, $2::jsonb) AS r';
  const res = await c.query<{ r: T }>(sql, [taskId, JSON.stringify(args)]);
  return res.rows[0]!.r;
}

/**
 * Expects `runtime.plan_show` to refuse the call with exactly `code`, then restores the
 * transaction.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param call the calling task and its p_args
 * @param code the plan error code
 */
export async function expectShowRefused(
  c: pg.Client,
  user: string,
  call: { taskId: string; args: PlanArgs },
  code: string,
): Promise<void> {
  await c.query('SAVEPOINT plan_show_refused');
  await expect(showPlan(c, user, call.taskId, call.args)).rejects.toMatchObject({
    code: PLAN_REFUSAL_STATE,
    message: code,
  });
  await c.query('ROLLBACK TO plan_show_refused');
}

/**
 * Sets the status of one plan task as the table owner.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param planId the plan
 * @param taskId the plan task
 * @param status the new status
 */
export async function setTaskStatus(
  c: pg.Client,
  user: string,
  planId: string,
  taskId: string,
  status: string,
): Promise<void> {
  await asOwner(
    c,
    user,
    'UPDATE runtime.plan_task SET status = $3 WHERE plan_id = $1 AND id = $2 AND user_id = $4',
    [planId, taskId, status, user],
  );
}

/**
 * Reads one plan row as the table owner.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param planId the plan
 * @returns the row
 */
export async function readPlan(c: pg.Client, user: string, planId: string): Promise<Row> {
  const rows = await asOwner(c, user, 'SELECT * FROM runtime.plan WHERE id = $1', [planId]);
  return rows[0]!;
}

/**
 * Reads the task rows of a plan as the table owner, by position.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param planId the plan
 * @returns the rows
 */
export function readPlanTasks(c: pg.Client, user: string, planId: string): Promise<Row[]> {
  return asOwner(c, user, 'SELECT * FROM runtime.plan_task WHERE plan_id = $1 ORDER BY position', [
    planId,
  ]);
}

/**
 * A new task as the plan tool's input holds it.
 * @param id the task id
 * @param extra fields to override or add
 * @returns the task object
 */
export function taskItem(id: string, extra: PlanArgs = {}): PlanArgs {
  return {
    id,
    wave: 1,
    title: `Task ${id}`,
    brief: 'Change the parser.',
    files: [`src/${id}.ts`],
    complexity: 'low',
    done_when: 'The parser test passes.',
    ...extra,
  };
}

/**
 * The p_args of a create: the tool input plus the repo key and label the worker adds.
 * @param extra fields to override or add
 * @returns the arguments
 */
export function createArgs(extra: PlanArgs = {}): PlanArgs {
  return {
    repo: 'https://git.example.org/team/app.git',
    repo_key: 'git.example.org/team/app',
    repo_label: 'team/app',
    request: 'Fix the parser.',
    goal: 'The parser accepts empty input.',
    tasks: [taskItem('t1'), taskItem('t2', { wave: 2 })],
    ...extra,
  };
}
