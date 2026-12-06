import { withUserContext } from '@magnet/db';
import type { TaskCancelledPayload } from '@magnet/runtime-contracts';
import type { Logger } from '@magnet/service-kit';
import { WorkflowNotFoundError } from '@temporalio/client';
import type pg from 'pg';
import { encodeTime, ulid } from 'ulid';
import { closeCancelledTask } from './task-cancel-record.js';
import { DEFAULT_RECONCILE_SETTINGS } from './task-reconcile-config.js';
import type { TaskReconcileMode, TaskReconcileSettings } from './task-reconcile-config.js';
import { UNFINISHED_LIST } from './thread-turn.js';

const MS_PER_MINUTE = 60_000;

/** Characters of the time part of a ULID (the rest is randomness). */
const ULID_TIME_LEN = 10;
const ULID_RANDOM_LEN = 16;

/** Rows one pass looks at (one Temporal describe each), so a pass stays short. */
export const MAX_PER_PASS = 100;

/**
 * Unfinished tasks with a workflow whose id is below `$1` (so created before a cutoff: a ULID
 * starts with its creation time) and above `$3` (NULL: from the oldest), oldest first, at most
 * `$2` (migration 0317; ids only, across tenants).
 */
const LIST_CANDIDATES =
  'SELECT id, user_id, workflow_id FROM runtime.task_reconcile_candidates($1, $2, $3)';

/**
 * The task as the closing step needs it, read in its tenant's context and only while it is still
 * unfinished. The thread is read from task.created, as the task-cancel subscriber does.
 */
const SELECT_TASK = `SELECT t.id, t.owner_agent_id::text AS agent_id, t.parent_task_id,
    ce.payload->>'threadId' AS thread_id
  FROM runtime.task t
  LEFT JOIN event_log.event ce ON ce.task_id = t.id AND ce.type = 'task.created'
  WHERE t.id = $1 AND t.workflow_id IS NOT NULL AND t.status IN (${UNFINISHED_LIST})`;

/** An unfinished task row older than the cutoff, as the lister returns it. */
export interface Candidate {
  id: string;
  user_id: string;
  workflow_id: string;
}

/** What Temporal says of a workflow: the name of its execution status. */
export interface WorkflowDescription {
  status: { name: string };
}

/** The Temporal client surface the reconciler reads: describe by workflow id (not visibility). */
export interface WorkflowDescriber {
  workflow: {
    getHandle(workflowId: string): { describe(): Promise<WorkflowDescription> };
  };
}

/** What the workflow of an unfinished task turned out to be. */
export type WorkflowState = 'running' | 'closed_cancelled' | 'gone' | 'ended_unclosed' | 'unknown';

/**
 * Classify a Temporal execution status. Only a workflow that was Cancelled or Terminated proves
 * the task will never finish. COMPLETED, FAILED and TIMED_OUT with an unfinished row point at a
 * lost final write (or a task failure): they are reported for a human, never closed here.
 * @param name - `status.name` of the described workflow.
 */
export function classifyStatus(name: string): WorkflowState {
  switch (name) {
    case 'RUNNING':
    case 'CONTINUED_AS_NEW':
      return 'running';
    case 'CANCELLED':
    case 'TERMINATED':
      return 'closed_cancelled';
    case 'COMPLETED':
    case 'FAILED':
    case 'TIMED_OUT':
      return 'ended_unclosed';
    default:
      return 'unknown';
  }
}

/**
 * The state of a workflow; NotFound is `gone`. NotFound does not mean the task is dead: a child
 * row is inserted (with its workflow id) before its workflow starts, and that wait can last up
 * to the approval wait (24 h), so a `gone` row is reported and never closed.
 */
async function stateOf(
  temporal: WorkflowDescriber,
  candidate: Candidate,
): Promise<{
  state: WorkflowState;
  status: string;
}> {
  try {
    const described = await temporal.workflow.getHandle(candidate.workflow_id).describe();
    return { state: classifyStatus(described.status.name), status: described.status.name };
  } catch (error) {
    if (error instanceof WorkflowNotFoundError) return { state: 'gone', status: 'NOT_FOUND' };
    throw error;
  }
}

/** What one pass did. */
export interface TaskReconcileResult {
  /** Rows looked at (one describe each). */
  examined: number;
  /** Rows whose workflow is still running: left alone. */
  running: number;
  /** Rows closed (`close` mode). */
  closed: number;
  /** Rows `close` mode would close (`log` mode). */
  wouldClose: number;
  /** Rows of a closed workflow that were not closed: top-level (no cancel reason to record) or ended another way. */
  reported: number;
  /** Rows finished or committed their end meanwhile: nothing written. */
  alreadyEnded: number;
  /** Rows whose describe or close failed; the rest were still handled. */
  failed: number;
  /** Where the next pass resumes (id of the last row looked at); null: start over. */
  next: string | null;
}

/** The SQLSTATE or error class of a failure, never the message (it can name a row). */
export function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string') return code;
  return error instanceof Error ? error.name : 'none';
}

/** The ULID text that sorts just before every id created at or after `cutoffMs`. */
export function cutoffId(cutoffMs: number): string {
  return encodeTime(Math.max(cutoffMs, 0), ULID_TIME_LEN) + '0'.repeat(ULID_RANDOM_LEN);
}

/** Dependencies of a pass. */
export interface ReconcileDeps {
  pool: pg.Pool;
  temporal: WorkflowDescriber;
  logger: Logger;
  newId?: () => string;
  /** Clock, ms since epoch (test seam); Date.now when unset. */
  now?: () => number;
  settings?: TaskReconcileSettings;
}

/** Counters are bumped on one object for the whole pass. */
type Tally = Omit<TaskReconcileResult, 'next'>;

/** What a pass needs to act on one row: the database, the logger, ids and Temporal. */
type PassDeps = Required<Pick<ReconcileDeps, 'pool' | 'logger' | 'newId'>> & {
  temporal: WorkflowDescriber;
};

/** The task as the closing step reads it. */
interface TaskRow {
  id: string;
  agent_id: string;
  parent_task_id: string | null;
  thread_id: string | null;
}

/** The task, read in its tenant's context; undefined when it is no longer unfinished. */
function readTask(pool: pg.Pool, candidate: Candidate): Promise<TaskRow | undefined> {
  return withUserContext(pool, candidate.user_id, async (c) => {
    const res = await c.query<TaskRow>(SELECT_TASK, [candidate.id]);
    return res.rows[0];
  });
}

/** Record a child task of a closed workflow as cancelled with its parent. */
async function recordClosed(deps: PassDeps, candidate: Candidate, row: TaskRow): Promise<boolean> {
  const payload: TaskCancelledPayload = {
    taskId: row.id,
    agentId: row.agent_id,
    ...(row.thread_id === null ? {} : { threadId: row.thread_id }),
    reason: 'parent_cancelled',
  };
  const outcome = await closeCancelledTask(deps.pool, deps.newId, {
    userId: candidate.user_id,
    taskId: row.id,
    payload,
  });
  return outcome.kind === 'cancelled';
}

/** The fields every per-task log line carries: ids and the workflow's status, no user id. */
function logFields(candidate: Candidate, workflowStatus: string) {
  return { taskId: candidate.id, workflowId: candidate.workflow_id, workflowStatus };
}

/**
 * Close one task of a Cancelled or Terminated workflow, as its workflow would have.
 * Only a child task (a parent started it) has a reason in the contract for this: it was cancelled
 * with its parent. A top-level one is reported and left (no reason is agreed for it).
 */
async function closeOne(
  deps: PassDeps,
  mode: TaskReconcileMode,
  candidate: Candidate,
  status: string,
  tally: Tally,
): Promise<void> {
  const row = await readTask(deps.pool, candidate);
  const fields = logFields(candidate, status);
  if (row === undefined) {
    tally.alreadyEnded += 1;
  } else if (row.parent_task_id === null) {
    tally.reported += 1;
    deps.logger.warn({ event: 'task_reconcile.top_level_left', ...fields }, TOP_LEVEL_TEXT);
  } else if (mode !== 'close') {
    tally.wouldClose += 1;
    deps.logger.info({ event: 'task_reconcile.would_close', ...fields }, 'would close');
  } else if (await recordClosed(deps, candidate, row)) {
    tally.closed += 1;
    deps.logger.info({ event: 'task_reconcile.closed', ...fields }, 'closed');
  } else {
    tally.alreadyEnded += 1;
  }
}

const TOP_LEVEL_TEXT =
  'unfinished top-level task of a closed workflow: no cancel reason to record, left as it is';

/** Handle one candidate: describe its workflow, then close, report or leave it. */
async function reconcileOne(
  deps: PassDeps,
  mode: TaskReconcileMode,
  candidate: Candidate,
  tally: Tally,
): Promise<void> {
  const { state, status } = await stateOf(deps.temporal, candidate);
  if (state === 'running') {
    tally.running += 1;
  } else if (state === 'closed_cancelled') {
    await closeOne(deps, mode, candidate, status, tally);
  } else if (state === 'gone') {
    tally.reported += 1;
    deps.logger.warn(
      { event: 'task_reconcile.workflow_not_found', ...logFields(candidate, status) },
      'unfinished task whose workflow Temporal does not know: left as it is (it may not have started yet)',
    );
  } else {
    tally.reported += 1;
    deps.logger.warn(
      { event: 'task_reconcile.workflow_ended_unclosed', ...logFields(candidate, status) },
      'unfinished task whose workflow ended another way: left for a human',
    );
  }
}

/** A fresh set of counters. */
function newTally(): Tally {
  return {
    examined: 0,
    running: 0,
    closed: 0,
    wouldClose: 0,
    reported: 0,
    alreadyEnded: 0,
    failed: 0,
  };
}

/** Handle each candidate; one row's failure is counted, and reported once by code. */
async function reconcileAll(
  deps: PassDeps,
  mode: TaskReconcileMode,
  rows: Candidate[],
): Promise<Tally> {
  const tally = newTally();
  const codes = new Set<string>();
  for (const candidate of rows) {
    tally.examined += 1;
    try {
      await reconcileOne(deps, mode, candidate, tally);
    } catch (error) {
      tally.failed += 1;
      codes.add(errorCode(error));
    }
  }
  if (tally.failed > 0) {
    deps.logger.error(
      { event: 'task_reconcile.row_failed', failed: tally.failed, codes: [...codes] },
      'reconcile failed for some tasks',
    );
  }
  return tally;
}

/**
 * One reconcile pass: take up to {@link MAX_PER_PASS} unfinished task rows older than the minimum
 * age, oldest first from `after`, describe each one's workflow in Temporal, and act on the answer:
 * Running (or continued as new): nothing. Cancelled or Terminated: in `close` mode
 * record the task as cancelled through {@link closeCancelledTask} (end lock, only a still
 * unfinished row, a committed reply wins, task.cancelled appended), in `log` mode only say so.
 * NotFound, Completed, Failed, TimedOut: logged for a human, never written (a NotFound child may
 * be waiting for its workflow to start). One row's failure is counted
 * and does not stop the others. Age alone is never a reason to touch a row.
 * @param deps - pool, Temporal describe client, logger and settings.
 * @param after - id the previous pass stopped at; null starts from the oldest row.
 * @returns the counts, and where to resume.
 */
export async function reconcileTasks(
  deps: ReconcileDeps,
  after: string | null = null,
): Promise<TaskReconcileResult> {
  const settings = deps.settings ?? DEFAULT_RECONCILE_SETTINGS;
  const cutoff = cutoffId((deps.now ?? Date.now)() - settings.minAgeMinutes * MS_PER_MINUTE);
  const listed = await deps.pool.query<Candidate>(LIST_CANDIDATES, [cutoff, MAX_PER_PASS, after]);
  const tally = await reconcileAll(
    { ...deps, newId: deps.newId ?? ulid },
    settings.mode,
    listed.rows,
  );
  const last = listed.rows.at(-1);
  const next = listed.rows.length < MAX_PER_PASS || last === undefined ? null : last.id;
  return { ...tally, next };
}
