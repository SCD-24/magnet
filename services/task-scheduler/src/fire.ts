import { withUserContext } from '@magnet/db';
import {
  AGENT_RUNTIME_QUEUE,
  EVENT_TYPES,
  TASK_WORKFLOW_NAME,
  workflowIdFor,
} from '@magnet/runtime-contracts';
import { nextFireAt } from '@magnet/runtime-contracts/schedule';
import type {
  TaskCreatedPayload,
  TaskWorkflowInput,
  TriggerFiredPayload,
} from '@magnet/runtime-contracts';
import type { Logger } from '@magnet/service-kit';
import { WorkflowExecutionAlreadyStartedError, WorkflowIdReusePolicy } from '@temporalio/client';
import type pg from 'pg';
import { ulid } from 'ulid';
import { accountSuspended, skipIfSuspended, skippedWhileSuspended } from './account-suspended.js';
import { FIND_FIRED, FIND_SKIPPED, INSERT_EVENT, LOCK } from './fire-sql.js';
import { idFloor, routineBlocked } from './routine-gate.js';
import {
  DEFAULT_EVENT_GOAL,
  DEFAULT_SCHEDULE_GOAL,
  SCHEDULER_SOURCE,
  buildUserText,
} from './triggers.js';
import type { EventLike } from './triggers.js';

/** Max unstarted tasks re-started per user per sweep. */
export const SWEEP_BATCH_SIZE = 100;

/** Sweep only considers tasks/events younger than this (24h). */
export const SWEEP_MAX_AGE_MS = 86_400_000;
/** `requested_by` stamped on tasks the scheduler creates. */
export const REQUESTED_BY = 'scheduler';
/**
 * Taint label a task inherits from an untrusted event. Same spelling as VM_OUTPUT_TAINT in
 * services/agent-worker/src/activities/untrusted-output.ts (the label the Policy Guard knows).
 */
const UNTRUSTED_EVENT_TAINT = 'web';

/** Temporal client surface used to start workflows. */
export interface WorkflowStarter {
  workflow: {
    start(
      name: string,
      options: {
        taskQueue: string;
        workflowId: string;
        args: [TaskWorkflowInput];
        workflowIdReusePolicy?: WorkflowIdReusePolicy;
      },
    ): Promise<unknown>;
  };
}

/** Dependencies of firing. */
export interface FireDeps {
  pool: pg.Pool;
  temporal: WorkflowStarter;
  logger: Logger;
  now?: () => Date;
  newId?: () => string;
  /** Age after which a queued scheduler task counts as unstarted (sweep). */
  startSweepGraceMs?: number;
  /** Tasks fetched per user per sweep page; defaults to SWEEP_BATCH_SIZE. */
  sweepBatchSize?: number;
  /** Max runs per routine per rolling 24h; defaults to 48. */
  routineMaxRunsPerDay?: number;
  /** Max routine runs per user per rolling 24h; defaults to 200. */
  userRoutineMaxRunsPerDay?: number;
}

/** A scheduling."trigger" row. */
export interface TriggerRow {
  id: string;
  user_id: string;
  agent_id: string;
  definition_version: number;
  kind: 'schedule' | 'event';
  spec: unknown;
  goal: string | null;
  next_fire_at: Date | null;
  /** Set on a routine's trigger row; absent/null for definition triggers. */
  routine_id?: string | null;
  /**
   * Who wrote `goal`, set on a routine's trigger row (`user` or `agent:<id>`); null for definition
   * triggers and for routine rows not yet re-synced since 0226. Copied to the task: the Guard
   * trusts a routine task's goal only when it is `user`.
   */
  goal_author?: string | null;
}

/** An event that matched an event trigger. */
export interface MatchedEvent extends EventLike {
  id: string;
}

/** Whether a fire created a task or was skipped (lost claim / replay). */
export type FireOutcome = 'fired' | 'skipped';

const CLAIM = `UPDATE scheduling."trigger" SET next_fire_at = $3
  WHERE id = $1 AND next_fire_at = $2 RETURNING id`;
const TRIGGER_STILL_CURRENT = `SELECT 1 FROM scheduling."trigger"
  WHERE id = $1 AND definition_version = $2 FOR SHARE`;
const INSERT_TASK = `INSERT INTO runtime.task
  (id, owner_agent_id, goal, status, workflow_id, user_id, mode, delegation_depth, source_event_id, requested_by, routine_id, definition_version, run_id, inherited_taint, unattended, goal_author)
  VALUES ($1, $2, $3, 'queued', $4, $5, 'normal', 0, $6, '${REQUESTED_BY}', $7, $8, $1, $9, $7::public.ulid IS NOT NULL, $10)
  ON CONFLICT (source_event_id, owner_agent_id) DO NOTHING RETURNING id`;
const SELECT_UNSTARTED = `SELECT t.id, t.user_id, t.owner_agent_id, t.goal, t.source_event_id, t.inherited_taint,
    e.payload->>'triggerId' AS trigger_id
  FROM runtime.task t LEFT JOIN event_log.event e ON e.id = t.source_event_id
  WHERE t.requested_by = '${REQUESTED_BY}' AND t.status = 'queued'
    AND t.id < $1 AND t.id > $2 AND t.id >= $4
  ORDER BY t.id LIMIT $3`;
const SELECT_USERS = `SELECT DISTINCT user_id FROM event_log.event
  WHERE type = 'trigger.fired' AND source = '${SCHEDULER_SOURCE}' AND id >= $1`;

interface Prepared {
  firedId: string;
  taskId: string;
  userText: string;
  taint: string[];
}

async function claim(c: pg.PoolClient, t: TriggerRow, now: Date): Promise<boolean> {
  if (t.next_fire_at === null) return false;
  const next = nextFireAt((t.spec as { schedule: string }).schedule, now);
  const res = await c.query(CLAIM, [t.id, t.next_fire_at, next]);
  return (res.rowCount ?? 0) > 0;
}

async function alreadyFired(c: pg.PoolClient, t: TriggerRow, matchedId: string): Promise<boolean> {
  await c.query(LOCK, [`${t.id}:${matchedId}`]);
  const res = await c.query(FIND_FIRED, [t.user_id, t.id, matchedId]);
  if ((res.rowCount ?? 0) > 0 || (await skippedWhileSuspended(c, t.id, matchedId))) return true;
  if (t.routine_id == null) return false;
  // An overlap-skipped event has no trigger.fired: dedupe on its routine.run.skipped.
  const skipped = await c.query(FIND_SKIPPED, [t.user_id, t.routine_id, matchedId]);
  return (skipped.rowCount ?? 0) > 0;
}

async function admit(
  c: pg.PoolClient,
  t: TriggerRow,
  matched: MatchedEvent | undefined,
  now: Date,
): Promise<boolean> {
  if (t.kind === 'schedule') return claim(c, t, now);
  if (matched === undefined) return false;
  // The trigger may have been deleted/replaced since the event was matched.
  const current = await c.query(TRIGGER_STILL_CURRENT, [t.id, t.definition_version]);
  if ((current.rowCount ?? 0) === 0) return false;
  return !(await alreadyFired(c, t, matched.id));
}

async function insertFired(
  c: pg.PoolClient,
  t: TriggerRow,
  p: Prepared,
  matchedEventId: string | undefined,
): Promise<void> {
  const fired: TriggerFiredPayload = {
    triggerId: t.id,
    agentId: t.agent_id,
    kind: t.kind,
    definitionVersion: t.definition_version,
    ...(matchedEventId === undefined ? {} : { matchedEventId }),
    taskId: p.taskId,
    ...(t.routine_id == null ? {} : { routineId: t.routine_id }),
  };
  const firedType = EVENT_TYPES.triggerFired;
  await c.query(INSERT_EVENT, [
    p.firedId,
    t.agent_id,
    p.taskId,
    firedType,
    JSON.stringify(fired),
    t.user_id,
  ]);
}

async function insertTaskCreated(
  c: pg.PoolClient,
  t: TriggerRow,
  p: Prepared,
  newId: () => string,
): Promise<void> {
  const created: TaskCreatedPayload = {
    taskId: p.taskId,
    ownerAgentId: t.agent_id,
    threadId: t.id,
  };
  const createdParams = [newId(), t.agent_id, p.taskId, EVENT_TYPES.taskCreated];
  await c.query(INSERT_EVENT, [...createdParams, JSON.stringify(created), t.user_id]);
}

async function insertRows(
  c: pg.PoolClient,
  t: TriggerRow,
  p: Prepared,
  matchedEventId: string | undefined,
  newId: () => string,
): Promise<boolean> {
  await insertFired(c, t, p, matchedEventId);
  const taskParams = [
    p.taskId,
    t.agent_id,
    p.userText,
    workflowIdFor(p.taskId),
    t.user_id,
    p.firedId,
    t.routine_id ?? null,
    // Pin the definition the trigger fired from, so the run uses that version's tools and rules.
    t.definition_version,
    p.taint,
    t.goal_author ?? null,
  ];
  const res = await c.query(INSERT_TASK, taskParams);
  if ((res.rowCount ?? 0) === 0) return false;
  await insertTaskCreated(c, t, p, newId);
  return true;
}

function prepare(newId: () => string, t: TriggerRow, matched: MatchedEvent | undefined): Prepared {
  const fallback = t.kind === 'schedule' ? DEFAULT_SCHEDULE_GOAL : DEFAULT_EVENT_GOAL;
  return {
    firedId: newId(),
    taskId: newId(),
    userText: buildUserText(t.goal ?? fallback, matched),
    taint: matched?.trust === 'untrusted' ? [UNTRUSTED_EVENT_TAINT] : [],
  };
}

function workflowInput(t: TriggerRow, p: Prepared): TaskWorkflowInput {
  return {
    taskId: p.taskId,
    userId: t.user_id,
    ownerAgentId: t.agent_id,
    threadId: t.id,
    sourceEventId: p.firedId,
    mode: 'normal',
    userText: p.userText,
    ...(t.routine_id == null ? {} : { unattended: true }),
    ...(p.taint.length === 0 ? {} : { taint: p.taint }),
  };
}

async function startWorkflow(deps: FireDeps, input: TaskWorkflowInput): Promise<void> {
  try {
    await deps.temporal.workflow.start(TASK_WORKFLOW_NAME, {
      taskQueue: AGENT_RUNTIME_QUEUE,
      workflowId: workflowIdFor(input.taskId),
      args: [input],
      workflowIdReusePolicy: WorkflowIdReusePolicy.WORKFLOW_ID_REUSE_POLICY_REJECT_DUPLICATE,
    });
  } catch (error) {
    if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
  }
}

interface CreateArgs {
  deps: FireDeps;
  trigger: TriggerRow;
  matched: MatchedEvent | undefined;
  prepared: Prepared;
  now: Date;
  newId: () => string;
}

/** Admit the fire, drop it for a suspended account, apply routine gating, then insert the rows. */
async function createTask(c: pg.PoolClient, a: CreateArgs): Promise<boolean> {
  const { trigger, matched, newId } = a;
  const skip = { userId: trigger.user_id, triggerId: trigger.id, matchedEventId: matched?.id };
  if (!(await admit(c, trigger, matched, a.now)) || (await skipIfSuspended(c, skip))) return false;
  if (trigger.routine_id != null) {
    const target = {
      userId: trigger.user_id,
      agentId: trigger.agent_id,
      routineId: trigger.routine_id,
      matchedEventId: matched?.id,
    };
    if (await routineBlocked(c, target, a.now, a.deps, newId)) return false;
  }
  return insertRows(c, trigger, a.prepared, matched?.id, newId);
}

/**
 * Fire one trigger: in a single tenant transaction claim it (schedule: optimistic next_fire_at
 * advance; event: per-(trigger, matched event) idempotency), append trigger.fired, create the
 * runtime.task (with the trigger's routine_id) and task.created. A suspended account's fire is
 * claimed (so no backlog builds up for its restore) and creates no task or event; an event fire
 * records a suspended-skip row so that event never runs after the restore. A routine
 * trigger whose previous task is still queued or running creates no task and appends
 * routine.run.skipped instead (overlap policy 'skip'), as does a routine that reached its
 * per-routine or per-user run cap over the trailing 24h (reason cap_routine | cap_user). After
 * commit the Temporal workflow is started; if that fails {@link sweepUnstarted} recovers it.
 * @param deps - pool, workflow starter, logger.
 * @param trigger - the trigger row.
 * @param opts - the matched event, for event triggers.
 * @returns 'fired', or 'skipped' when another worker claimed it / the event was handled.
 */
export async function fireTrigger(
  deps: FireDeps,
  trigger: TriggerRow,
  opts: { matchedEvent?: MatchedEvent } = {},
): Promise<FireOutcome> {
  const newId = deps.newId ?? ulid;
  const now = (deps.now ?? (() => new Date()))();
  const prepared = prepare(newId, trigger, opts.matchedEvent);
  const created = await withUserContext(deps.pool, trigger.user_id, (c) =>
    createTask(c, { deps, trigger, matched: opts.matchedEvent, prepared, now, newId }),
  );
  if (!created) return 'skipped';
  await startWorkflow(deps, workflowInput(trigger, prepared));
  deps.logger.info(
    { event: 'trigger.fired', triggerId: trigger.id, taskId: prepared.taskId, kind: trigger.kind },
    'trigger fired',
  );
  return 'fired';
}

interface UnstartedRow {
  id: string;
  user_id: string;
  owner_agent_id: string;
  goal: string | null;
  source_event_id: string;
  inherited_taint: string[];
  trigger_id: string | null;
}

async function restart(deps: FireDeps, row: UnstartedRow): Promise<void> {
  // The thread id is the trigger id; it is recoverable from the trigger.fired event that
  // is the task's source event, so the sweep needs no trigger row (it may be gone).
  await startWorkflow(deps, {
    taskId: row.id,
    userId: row.user_id,
    ownerAgentId: row.owner_agent_id,
    threadId: row.trigger_id ?? row.id,
    sourceEventId: row.source_event_id,
    mode: 'normal',
    userText: row.goal ?? '',
    ...(row.inherited_taint.length === 0 ? {} : { taint: row.inherited_taint }),
  });
  deps.logger.info({ event: 'sweep.restarted', taskId: row.id }, 'restarted unstarted task');
}

interface SweepBounds {
  /** Exclusive upper id bound (tasks older than the grace). */
  upper: string;
  /** Inclusive lower id bound (max sweep age). */
  lower: string;
  batch: number;
}

/** Keyset-paginate one user's eligible tasks so each gets a start attempt; none if suspended. */
async function sweepUser(deps: FireDeps, userId: string, b: SweepBounds): Promise<number> {
  if (await withUserContext(deps.pool, userId, (c) => accountSuspended(c, userId))) return 0;
  let last = '';
  let attempts = 0;
  let count = b.batch;
  while (count === b.batch) {
    const rows = await withUserContext(deps.pool, userId, async (c) => {
      const res = await c.query<UnstartedRow>(SELECT_UNSTARTED, [b.upper, last, b.batch, b.lower]);
      return res.rows;
    });
    for (const row of rows) {
      await restart(deps, row);
      attempts += 1;
    }
    count = rows.length;
    last = rows.at(-1)?.id ?? last;
  }
  return attempts;
}

/**
 * Re-attempt the workflow start of scheduler tasks left queued (start failed after commit).
 * Users come from recent trigger.fired events (not current trigger rows, which may be gone);
 * only tasks within SWEEP_MAX_AGE_MS are considered. A duplicate start is swallowed.
 * @param deps - pool, workflow starter, logger, startSweepGraceMs, sweepBatchSize.
 * @returns the number of start attempts made.
 */
export async function sweepUnstarted(deps: FireDeps): Promise<number> {
  const grace = deps.startSweepGraceMs ?? 0;
  const nowMs = (deps.now ?? (() => new Date()))().getTime();
  const lower = idFloor(nowMs - SWEEP_MAX_AGE_MS);
  const bounds = {
    upper: idFloor(nowMs - grace),
    lower,
    batch: deps.sweepBatchSize ?? SWEEP_BATCH_SIZE,
  };
  const users = await deps.pool.query<{ user_id: string }>(SELECT_USERS, [lower]);
  let attempts = 0;
  for (const { user_id: userId } of users.rows) attempts += await sweepUser(deps, userId, bounds);
  return attempts;
}
