import { withUserContext } from '@magnet/db';
import { EVENT_TYPES, originField } from '@magnet/runtime-contracts';
import type {
  CollectSubAgentResultInput,
  CollectSubAgentResultResult,
  EndSubAgentsInput,
} from '@magnet/runtime-contracts';
import type pg from 'pg';
import { frameAgentMessage } from './agent-message-frame.js';
import { clipped } from './agent-reply-return.js';
import { failureDetail } from './delegation-result.js';
import { progressOf } from './delegation-progress.js';
import { replySchema } from './room-reply-subscriber.js';
import { workspaceNote } from './sub-agent-workspace.js';
import { UNFINISHED_LIST } from './thread-turn.js';
import {
  cancelledAfterWrapUpLine,
  SELECT_REPLY_AFTER_WRAP_UP,
  wasAskedToWrapUp,
  wrappedUpLine,
} from './wrap-up-flag.js';
import type { WorkspaceClient } from './sub-agent-workspace.js';

/** Dependencies of the sub-agent lifecycle activities. */
export interface SubAgentLifecycleDeps {
  pool: pg.Pool;
  /** The VM's workspace operations; without them an isolated sub-agent's folder is left alone. */
  workspaces?: WorkspaceClient;
}

// The child's last reply is its final answer; a room post has the same type but a `via`.
const SELECT_REPLY = `SELECT payload FROM event_log.event
  WHERE task_id = $1 AND type = '${EVENT_TYPES.agentReply}' AND trust = 'untrusted'
    AND payload->>'via' IS NULL
  ORDER BY id DESC LIMIT 1`;

const END_ONE = `UPDATE runtime.sub_agent SET status = $2, ended_at = now()
  WHERE id = $1 AND status = 'running'`;

// A sub-agent that did not complete has no workflow left to finish its child task: its own
// failure record cannot run once it is cancelled, and a child that never started has none. The
// task is closed here, or its agent would count as busy forever. A finished child keeps its status.
const END_CHILD_TASK = `UPDATE runtime.task t SET status = $2
  FROM runtime.sub_agent s
  WHERE s.id = $1 AND t.id = s.child_task_id AND t.status IN (${UNFINISHED_LIST})`;

const SELECT_WORKSPACE = `SELECT id, agent_id, workspace_path, workspace_repo, workspace_branch,
    workspace_base_sha
  FROM runtime.sub_agent
  WHERE id = $1 AND isolation = 'workspace' AND workspace_state = 'ready'`;

const SELECT_TREE_WORKSPACES = `WITH RECURSIVE tree AS (
    SELECT id, child_task_id FROM runtime.sub_agent WHERE parent_task_id = $1
    UNION
    SELECT s.id, s.child_task_id FROM runtime.sub_agent s JOIN tree t ON s.parent_task_id = t.child_task_id
  )
  SELECT s.id, s.agent_id, s.workspace_path, s.workspace_repo, s.workspace_branch,
    s.workspace_base_sha
  FROM runtime.sub_agent s JOIN tree ON s.id = tree.id
  WHERE s.isolation = 'workspace' AND s.workspace_state = 'ready'`;

const SET_WORKSPACE_FINISHED = `UPDATE runtime.sub_agent
  SET workspace_changed = $2, workspace_state = $3, workspace_head_sha = $4
  WHERE id = $1 AND workspace_state = 'ready'`;

// A folder still 'pending' when its sub-agent ends was never recorded; if the VM made it, it is an
// unchanged worktree the agent can remove with `devflow worktrees --prune`.
const FAIL_PENDING_WORKSPACE = `UPDATE runtime.sub_agent SET workspace_state = 'failed'
  WHERE id = $1 AND workspace_state = 'pending'`;

// True when the ended child was a reviewer whose review was still running (never recorded).
const REVIEW_ENDED = 'SELECT runtime.plan_review_ended($1) AS ended';

/** Told to the lead when a reviewer completed without recording its review. */
const NOT_RECORDED_TEXT = ' The review was not recorded.';

const RELEASE_HOLD = 'DELETE FROM runtime.sub_agent_desktop_hold WHERE sub_agent_id = $1';

// The task's sub-agents and, recursively, theirs (a sub-agent's own child task spawns more). Every
// child task of the tree that is still unfinished is closed with them (see END_CHILD_TASK), as
// 'cancelled' like the tasks of a deleted agent; no event is written, as there.
const END_TREE = `WITH RECURSIVE tree AS (
    SELECT id, child_task_id FROM runtime.sub_agent WHERE parent_task_id = $1
    UNION
    SELECT s.id, s.child_task_id FROM runtime.sub_agent s JOIN tree t ON s.parent_task_id = t.child_task_id
  ), ended AS (
    UPDATE runtime.sub_agent s SET status = 'cancelled', ended_at = now()
    FROM tree WHERE s.id = tree.id AND s.status = 'running'
      AND s.workspace_state IS DISTINCT FROM 'pending'
    RETURNING s.id
  ), abandoned AS (
    -- A pending folder ends as 'failed' (see FAIL_PENDING_WORKSPACE). Its row is ended here, not in
    -- ended: one statement must not update the same row twice.
    UPDATE runtime.sub_agent s SET workspace_state = 'failed',
      status = CASE WHEN s.status = 'running' THEN 'cancelled' ELSE s.status END,
      ended_at = CASE WHEN s.status = 'running' THEN now() ELSE s.ended_at END
    FROM tree WHERE s.id = tree.id AND s.workspace_state = 'pending'
  ), closed AS (
    UPDATE runtime.task t SET status = 'cancelled'
    FROM tree WHERE t.id = tree.child_task_id AND t.status IN (${UNFINISHED_LIST})
  )
  DELETE FROM runtime.sub_agent_desktop_hold h
  WHERE h.sub_agent_id IN (SELECT id FROM tree)`;

const FAILED_TEXT = (name: string, detail: string): string =>
  `sub-agent ${name} could not complete the task (failed${detail})`;
const TIMED_OUT_TEXT = (name: string, asked: boolean): string =>
  `sub-agent ${name} did not finish in time; ${asked ? 'it was asked to wrap up first, then cancelled' : 'it was cancelled'}`;

/**
 * The status that closes the child task of a sub-agent ended with this outcome: a child cancelled
 * at the wait limit is 'cancelled', one that failed (or never started) is 'failed'. Undefined for
 * a completed child, which recorded its own end.
 */
function childTaskStatus(outcome: CollectSubAgentResultInput['outcome']): string | undefined {
  if (outcome === 'timed_out') return 'cancelled';
  return outcome === 'failed' ? 'failed' : undefined;
}

/**
 * Mark one sub-agent ended with its outcome, fail its folder if still pending, close its child
 * task when it did not complete, fail a reviewer's review that is still running and release its
 * desktop hold, in one transaction. Returns true when a review was failed here: its reviewer never
 * recorded it.
 */
async function endOne(
  deps: SubAgentLifecycleDeps,
  input: CollectSubAgentResultInput,
): Promise<boolean> {
  const taskStatus = childTaskStatus(input.outcome);
  return withUserContext(deps.pool, input.userId, async (c) => {
    await c.query(END_ONE, [input.subAgentId, input.outcome]);
    await c.query(FAIL_PENDING_WORKSPACE, [input.subAgentId]);
    if (taskStatus !== undefined) await c.query(END_CHILD_TASK, [input.subAgentId, taskStatus]);
    const ended = await c.query<{ ended: boolean }>(REVIEW_ENDED, [input.childTaskId]);
    await c.query(RELEASE_HOLD, [input.subAgentId]);
    return ended.rows[0]?.ended === true;
  });
}

interface WorkspaceRow {
  id: string;
  agent_id: string;
  workspace_path: string;
  workspace_repo: string | null;
  workspace_branch: string | null;
  workspace_base_sha: string | null;
}

interface FinishedWorkspace {
  path: string;
  branch?: string;
  kept: boolean;
}

/** The VM's finish request for one row: a folder has no repository and an empty base commit. */
function finishRequest(userId: string, r: WorkspaceRow): Parameters<WorkspaceClient['finish']>[0] {
  return {
    ...{ userId, agentId: r.agent_id, subAgentId: r.id, baseSha: r.workspace_base_sha ?? '' },
    ...(r.workspace_repo === null ? {} : { repoPath: r.workspace_repo }),
  };
}

/** Ask the VM to end each folder (it removes an unchanged one) and store the answer. */
async function finishWorkspaces(
  deps: SubAgentLifecycleDeps,
  userId: string,
  rows: WorkspaceRow[],
): Promise<Map<string, FinishedWorkspace>> {
  const done = new Map<string, FinishedWorkspace>();
  const { workspaces } = deps;
  if (workspaces === undefined) return done;
  for (const r of rows) {
    try {
      const { kept, headSha } = await workspaces.finish(finishRequest(userId, r));
      const state = kept ? 'kept' : 'removed';
      const head = headSha === '' ? null : headSha;
      await withUserContext(deps.pool, userId, (c) =>
        c.query(SET_WORKSPACE_FINISHED, [r.id, kept, state, head]),
      );
      const branch = r.workspace_branch === null ? {} : { branch: r.workspace_branch };
      done.set(r.id, { path: r.workspace_path, ...branch, kept });
    } catch {
      // The folder stays; the next end of the task asks again.
    }
  }
  return done;
}

async function finishOne(deps: SubAgentLifecycleDeps, input: CollectSubAgentResultInput) {
  if (deps.workspaces === undefined) return undefined;
  const rows = await withUserContext(deps.pool, input.userId, async (c) => {
    const res = await c.query<WorkspaceRow>(SELECT_WORKSPACE, [input.subAgentId]);
    return res.rows;
  });
  return (await finishWorkspaces(deps, input.userId, rows)).get(input.subAgentId);
}

async function loadReply(
  deps: SubAgentLifecycleDeps,
  input: CollectSubAgentResultInput,
  sql = SELECT_REPLY,
) {
  const payload = await withUserContext(deps.pool, input.userId, async (c) => {
    const res = await c.query<{ payload: unknown }>(sql, [input.childTaskId]);
    return res.rows[0]?.payload;
  });
  const parsed = replySchema.safeParse(payload);
  if (!parsed.success || parsed.data.taskId !== input.childTaskId) return undefined;
  return parsed.data;
}

/** What the lead reads of a completed sub-agent: its framed answer, the runtime's own lines around it. */
async function completedText(
  deps: SubAgentLifecycleDeps,
  input: CollectSubAgentResultInput,
  reply: { text: string },
  facts: { note: string; unrecorded: boolean },
): Promise<string> {
  const { note, unrecorded } = facts;
  const text = `${clipped(reply.text)}${note === '' ? '' : `\n\n${note.trim()}`}`;
  const framed = frameAgentMessage({
    ...{ senderAgentId: input.parentAgentId, senderHandle: input.name, hop: 0 },
    ...{ text, kind: 'delegation_result' },
  });
  // Written by the runtime, so the review note follows the framed answer, outside its untrusted
  // envelope; the wrap-up line goes before it, also outside.
  const body = unrecorded ? `${framed}${NOT_RECORDED_TEXT}` : framed;
  const asked = await wasAskedToWrapUp(deps.pool, input.userId, input.childTaskId);
  return asked ? `${wrappedUpLine(input.name, 'sub-agent')}\n${body}` : body;
}

/**
 * The reply of a sub-agent that was asked to wrap up and was cancelled anyway, framed like a
 * completed one under a fixed platform line; still an error, so the lead never counts it as a
 * finished task. Reads only. Undefined, so the fixed timeout text stands, when it was not asked,
 * wrote no reply after the request, or any read fails (#884).
 */
async function handoverText(
  deps: SubAgentLifecycleDeps,
  input: CollectSubAgentResultInput,
  note: string,
): Promise<
  { content: string; reply: Pick<CollectSubAgentResultResult, 'taint' | 'origin'> } | undefined
> {
  try {
    if (!(await wasAskedToWrapUp(deps.pool, input.userId, input.childTaskId))) return undefined;
    const reply = await loadReply(deps, input, SELECT_REPLY_AFTER_WRAP_UP);
    if (reply === undefined) return undefined;
    const text = `${clipped(reply.text)}${note === '' ? '' : `\n\n${note.trim()}`}`;
    const framed = frameAgentMessage({
      ...{ senderAgentId: input.parentAgentId, senderHandle: input.name, hop: 0 },
      ...{ text, kind: 'delegation_result' },
    });
    return { content: `${cancelledAfterWrapUpLine(input.name, 'sub-agent')}\n${framed}`, reply };
  } catch {
    return undefined;
  }
}

/** The timed-out result: the sub-agent's reply after the wrap-up request when it wrote one, else the fixed text. */
async function timedOutResult(
  deps: SubAgentLifecycleDeps,
  input: CollectSubAgentResultInput,
  note: string,
): Promise<CollectSubAgentResultResult> {
  const handover = await handoverText(deps, input, note);
  if (handover !== undefined) {
    const { content, reply } = handover;
    return { content, isError: true, taint: reply.taint ?? [], ...originField(reply.origin) };
  }
  const progress = await progressOf(deps.pool, input.userId, input.childTaskId);
  const asked = await wasAskedToWrapUp(deps.pool, input.userId, input.childTaskId);
  return { content: `${TIMED_OUT_TEXT(input.name, asked)}${progress}${note}`, isError: true };
}

/**
 * Build the collectSubAgentResult activity: record the child's outcome on its sub_agent row
 * (releasing any desktop hold), and return its final answer framed as untrusted data carrying
 * the reply's taint. A child that did not complete returns a fixed error text (a failed one may add
 * a fixed phrase for its failure code). A reviewer that completed without recording its review has
 * that said after its answer.
 */
export function collectSubAgentResult(
  deps: SubAgentLifecycleDeps,
): (input: CollectSubAgentResultInput) => Promise<CollectSubAgentResultResult> {
  return async (input) => {
    const reply = input.outcome === 'completed' ? await loadReply(deps, input) : undefined;
    const outcome = input.outcome === 'completed' && reply === undefined ? 'failed' : input.outcome;
    const unrecorded = await endOne(deps, { ...input, outcome });
    const ws = await finishOne(deps, input);
    const note = ws === undefined ? '' : ` ${workspaceNote(ws)}`;
    if (outcome === 'timed_out') return timedOutResult(deps, input, note);
    if (reply === undefined) {
      // A child that completed without a reply has no task.failed to read.
      const detail =
        input.outcome === 'failed'
          ? await failureDetail(deps.pool, input.userId, input.childTaskId)
          : '';
      return { content: `${FAILED_TEXT(input.name, detail)}${note}`, isError: true };
    }
    const content = await completedText(deps, input, reply, { note, unrecorded });
    return { content, isError: false, taint: reply.taint ?? [], ...originField(reply.origin) };
  };
}

/**
 * Build the endSubAgents activity: mark every still-running sub-agent of the task and its
 * descendants cancelled, close their unfinished child tasks and drop their desktop holds.
 * Idempotent; child workflows are cancelled by their parent-close policy.
 */
export function endSubAgents(
  deps: SubAgentLifecycleDeps,
): (input: EndSubAgentsInput) => Promise<void> {
  return async ({ userId, taskId }) => {
    if (deps.workspaces !== undefined) {
      const rows = await withUserContext(deps.pool, userId, async (c) => {
        const res = await c.query<WorkspaceRow>(SELECT_TREE_WORKSPACES, [taskId]);
        return res.rows;
      });
      await finishWorkspaces(deps, userId, rows);
    }
    await withUserContext(deps.pool, userId, (c) => c.query(END_TREE, [taskId]));
  };
}
