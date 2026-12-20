import { withUserContext } from '@magnet/db';
import type { TaskCancelledPayload } from '@magnet/runtime-contracts';
import type { Logger } from '@magnet/service-kit';
import { WorkflowNotFoundError } from '@temporalio/client';
import type pg from 'pg';
import { encodeTime, ulid } from 'ulid';
import { closeCancelledTask, closeLostTask } from './task-cancel-record.js';
import { DEFAULT_RECONCILE_SETTINGS } from './task-reconcile-config.js';
import type { TaskReconcileMode, TaskReconcileSettings } from './task-reconcile-config.js';
import { UNFINISHED_LIST } from './thread-turn.js';

const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;

const ULID_TIME_LEN = 10;
const ULID_RANDOM_LEN = 16;

export const MAX_PER_PASS = 100;

const LIST_CANDIDATES =
  'SELECT id, user_id, workflow_id FROM runtime.task_reconcile_candidates($1, $2, $3)';

const SELECT_TASK = `SELECT t.id, t.owner_agent_id::text AS agent_id, t.parent_task_id,
    ce.payload->>'threadId' AS thread_id
  FROM runtime.task t
  LEFT JOIN event_log.event ce ON ce.task_id = t.id AND ce.type = 'task.created'
  WHERE t.id = $1 AND t.workflow_id IS NOT NULL AND t.status IN (${UNFINISHED_LIST})`;

export interface Candidate {
  id: string;
  user_id: string;
  workflow_id: string;
}

export interface WorkflowDescription {
  status: { name: string };
}

export interface WorkflowDescriber {
  workflow: {
    getHandle(workflowId: string): { describe(): Promise<WorkflowDescription> };
  };
}

export type WorkflowState = 'running' | 'closed_cancelled' | 'gone' | 'ended_unclosed' | 'unknown';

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

export interface TaskReconcileResult {
  examined: number;
  running: number;
  closed: number;
  wouldClose: number;
  reported: number;
  alreadyEnded: number;
  failed: number;
  next: string | null;
}

export function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string') return code;
  return error instanceof Error ? error.name : 'none';
}

export function cutoffId(cutoffMs: number): string {
  return encodeTime(Math.max(cutoffMs, 0), ULID_TIME_LEN) + '0'.repeat(ULID_RANDOM_LEN);
}

export interface ReconcileDeps {
  pool: pg.Pool;
  temporal: WorkflowDescriber;
  logger: Logger;
  newId?: () => string;
  now?: () => number;
  settings?: TaskReconcileSettings;
}

type Tally = Omit<TaskReconcileResult, 'next'>;

type PassDeps = Required<Pick<ReconcileDeps, 'pool' | 'logger' | 'newId'>> & {
  temporal: WorkflowDescriber;
  notFoundCutoff: string | null;
};

interface TaskRow {
  id: string;
  agent_id: string;
  parent_task_id: string | null;
  thread_id: string | null;
}

function readTask(pool: pg.Pool, candidate: Candidate): Promise<TaskRow | undefined> {
  return withUserContext(pool, candidate.user_id, async (c) => {
    const res = await c.query<TaskRow>(SELECT_TASK, [candidate.id]);
    return res.rows[0];
  });
}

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

function logFields(candidate: Candidate, workflowStatus: string) {
  return { taskId: candidate.id, workflowId: candidate.workflow_id, workflowStatus };
}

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

async function parentRunning(temporal: WorkflowDescriber, parentTaskId: string): Promise<boolean> {
  try {
    const described = await temporal.workflow.getHandle(`task-${parentTaskId}`).describe();
    return classifyStatus(described.status.name) === 'running';
  } catch (error) {
    if (error instanceof WorkflowNotFoundError) return false;
    return true;
  }
}

const NOT_FOUND_TEXT =
  'unfinished task whose workflow Temporal does not know: left as it is (it may not have started yet)';
const NOT_FOUND_PARENT_RUNNING_TEXT =
  'unfinished task whose workflow Temporal does not know: parent workflow is still running';

function warnNotFound(
  deps: PassDeps,
  fields: Record<string, string>,
  tally: Tally,
  message: string,
): void {
  tally.reported += 1;
  deps.logger.warn({ event: 'task_reconcile.workflow_not_found', ...fields }, message);
}

async function applyLostClose(
  deps: PassDeps,
  mode: TaskReconcileMode,
  candidate: Candidate,
  row: TaskRow,
  fields: Record<string, string>,
  tally: Tally,
): Promise<void> {
  if (mode !== 'close') {
    tally.wouldClose += 1;
    deps.logger.info({ event: 'task_reconcile.would_close_lost', ...fields }, 'would close lost');
    return;
  }
  const outcome = await closeLostTask(deps.pool, deps.newId, {
    userId: candidate.user_id,
    taskId: row.id,
    agentId: row.agent_id,
    ...(row.thread_id === null ? {} : { threadId: row.thread_id }),
  });
  if (outcome === 'finished') tally.alreadyEnded += 1;
  else {
    tally.closed += 1;
    deps.logger.info({ event: 'task_reconcile.closed_lost', ...fields, outcome }, 'closed lost');
  }
}

async function closeLostOne(
  deps: PassDeps,
  mode: TaskReconcileMode,
  candidate: Candidate,
  status: string,
  tally: Tally,
): Promise<void> {
  const fields = logFields(candidate, status);
  if (deps.notFoundCutoff === null || candidate.id >= deps.notFoundCutoff) {
    warnNotFound(deps, fields, tally, NOT_FOUND_TEXT);
    return;
  }
  const row = await readTask(deps.pool, candidate);
  if (row === undefined) {
    tally.alreadyEnded += 1;
    return;
  }
  if (row.parent_task_id !== null && (await parentRunning(deps.temporal, row.parent_task_id))) {
    warnNotFound(deps, fields, tally, NOT_FOUND_PARENT_RUNNING_TEXT);
    return;
  }
  await applyLostClose(deps, mode, candidate, row, fields, tally);
}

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
    await closeLostOne(deps, mode, candidate, status, tally);
  } else {
    tally.reported += 1;
    deps.logger.warn(
      { event: 'task_reconcile.workflow_ended_unclosed', ...logFields(candidate, status) },
      'unfinished task whose workflow ended another way: left for a human',
    );
  }
}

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

export async function reconcileTasks(
  deps: ReconcileDeps,
  after: string | null = null,
): Promise<TaskReconcileResult> {
  const settings = deps.settings ?? DEFAULT_RECONCILE_SETTINGS;
  const nowMs = (deps.now ?? Date.now)();
  const cutoff = cutoffId(nowMs - settings.minAgeMinutes * MS_PER_MINUTE);
  const notFoundHours = settings.notFoundMinAgeHours ?? 0;
  const notFoundCutoff = notFoundHours > 0 ? cutoffId(nowMs - notFoundHours * MS_PER_HOUR) : null;
  const listed = await deps.pool.query<Candidate>(LIST_CANDIDATES, [cutoff, MAX_PER_PASS, after]);
  const tally = await reconcileAll(
    { ...deps, newId: deps.newId ?? ulid, notFoundCutoff },
    settings.mode,
    listed.rows,
  );
  const last = listed.rows.at(-1);
  const next = listed.rows.length < MAX_PER_PASS || last === undefined ? null : last.id;
  return { ...tally, next };
}
