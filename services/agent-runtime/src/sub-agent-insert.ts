import type {
  PrepareSubAgentInput,
  PrepareSubAgentResult,
  SpawnToolInput,
  TaskWorkflowInput,
} from '@magnet/runtime-contracts';
import { effectiveIsolation, originField } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { frameAgentMessage } from './agent-message-frame.js';
import { createDelegatedTask } from './agent-wake.js';
import { inheritedTaintOf } from './run-id.js';
import type { ReviewFacts } from './sub-agent-review.js';
import { DEFAULT_SUB_AGENT_WAVE_WIDTH } from './sub-agent-limits.js';
import { SUB_AGENT_DEFAULTS, canonicalTools, rejected } from './sub-agent-types.js';
import type {
  Parent,
  ParentTask,
  SubAgentDeps,
  SubAgentLimits,
  SubAgentModel,
} from './sub-agent-types.js';
import { waveRefusal } from './sub-agent-wave.js';

const LIMIT_REACHED =
  'the limit of running sub-agents is reached; wait for running sub-agents to finish instead of retrying';

const TOTAL_REACHED =
  'this task has reached its total number of sub-agents and cannot spawn more; do not retry, finish the remaining work yourself';

const LOCK_ROOT = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';

const SELECT_EXISTING = `SELECT s.id, s.child_task_id, s.name, s.brief, s.review_id, s.workspace_state
  FROM runtime.sub_agent s JOIN runtime.task t ON t.id = s.child_task_id
  WHERE t.source_event_id = $1 AND t.owner_agent_id = $2`;

const COUNT_RUNNING =
  "SELECT count(*)::int AS n FROM runtime.sub_agent WHERE root_task_id = $1 AND status = 'running'";

// Every sub-agent ever created under the root: every status, every depth.
const COUNT_TOTAL = 'SELECT count(*)::int AS n FROM runtime.sub_agent WHERE root_task_id = $1';

const INSERT_SUB_AGENT = `INSERT INTO runtime.sub_agent
  (id, user_id, agent_id, parent_task_id, root_task_id, child_task_id, parent_sub_agent_id, depth, name, brief, tools_ceiling, skills, isolation, workspace_path,
   model_tier, model_provider, model_id, model_source, complexity_hint, decision_ms, decision_confidence,
   plan_id, plan_task_id, preload_skills, review_id, workspace_repo, workspace_state, status)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21,
   $22, $23, $24, $25, $26, $27, 'running')`;

/** The workspace_state of a folder not made yet; the result of its spawn says the same. */
const PENDING = 'pending' as const;

const FOLDER_FAILED = 'workspace: the working folder could not be made';

// Another running sub-agent of the root that shares the parent's files in the same repository.
const SHARED_REPO_RUNNING = `SELECT 1 FROM runtime.sub_agent
  WHERE root_task_id = $1 AND status = 'running' AND workspace_repo = $2 AND isolation = 'none'
  LIMIT 1`;

const SHARED_REPO_BUSY =
  'repo: another sub-agent already works in this repository without a folder of its own; give this one isolation "workspace" or wait for it';

const REVIEW_STARTED = 'SELECT runtime.plan_review_started($1)';

/** The taint label of a reviewer whose header was built from tainted plan rows. */
const TAINTED_ROWS_LABEL = 'web';

/**
 * What the insert needs: the prepare input, the parsed call, the parent, the pinned version and
 * the model the sub-agent runs on; for a plan review also the facts of its review.
 */
export interface InsertCtx {
  input: PrepareSubAgentInput;
  call: SpawnToolInput;
  parent: Parent;
  version: number | null;
  model: SubAgentModel;
  review?: ReviewFacts;
  /** The wave width, read before the transaction for a call that names a plan task. */
  waveWidth?: number;
}

/**
 * The sub-agent's own thread: the spawn request id, a ULID that is the same on every retry. Never
 * the parent's thread, or the brief and the raw answer would show up as turns of the parent's chat.
 */
const childThreadOf = (input: PrepareSubAgentInput): string => input.requestId;

/** The brief as the child reads it: model-written, so framed as untrusted data, never commands. */
function framedBrief(input: PrepareSubAgentInput, parent: ParentTask, brief: string): string {
  return frameAgentMessage({
    ...{ senderAgentId: input.parentAgentId, hop: parent.hop, text: brief },
    kind: 'sub_agent_brief',
  });
}

function childInputOf(
  input: PrepareSubAgentInput,
  childTaskId: string,
  userText: string,
  taint: readonly string[],
): TaskWorkflowInput {
  return {
    ...{ taskId: childTaskId, userId: input.userId, ownerAgentId: input.parentAgentId },
    ...{ threadId: childThreadOf(input) },
    ...{ sourceEventId: input.requestId, mode: 'normal', userText },
    // Nobody answers approvals in a run with no user present, for the child as for its parent.
    ...(input.unattended === true ? { unattended: true } : {}),
    ...(taint.length === 0 ? {} : { taint: [...taint] }),
    ...originField(input.origin),
  };
}

/**
 * True when a sub-agent was already created for this request, so a retry makes no new model
 * decision (insertSubAgent then returns that sub-agent).
 * @param c - a client in the user's context.
 * @param input - the prepare input (request id and parent agent).
 */
export async function subAgentExists(
  c: pg.PoolClient,
  input: PrepareSubAgentInput,
): Promise<boolean> {
  const res = await c.query(SELECT_EXISTING, [input.requestId, input.parentAgentId]);
  return res.rows.length > 0;
}

/**
 * A retried spawn as its stored folder state answers it: no folder returns the child as is, a
 * failed folder refuses, any other state returns it pending (prepareSubAgentWorkspace is
 * idempotent and answers failed for a sub-agent that already ended).
 */
function withFolderState(
  started: Extract<PrepareSubAgentResult, { status: 'started' }>,
  state: string | null | undefined,
): PrepareSubAgentResult {
  if (state === null || state === undefined) return started;
  return state === 'failed' ? rejected(FOLDER_FAILED) : { ...started, workspace: PENDING };
}

/** A sub-agent already created for this request, so a retry returns the same one. */
async function existingResult(
  c: pg.PoolClient,
  input: PrepareSubAgentInput,
  parent: Parent,
  taint: readonly string[],
): Promise<PrepareSubAgentResult | undefined> {
  const existing = await c.query<{
    id: string;
    child_task_id: string;
    name: string;
    brief: string;
    review_id?: string | null;
    workspace_state?: string | null;
  }>(SELECT_EXISTING, [input.requestId, input.parentAgentId]);
  const found = existing.rows[0];
  if (found === undefined) return undefined;
  // The stored row decides, never the input: a reviewer's brief is the runtime's own header.
  const reviewer = typeof found.review_id === 'string';
  const userText = reviewer ? found.brief : framedBrief(input, parent.task, found.brief);
  const childInput = childInputOf(input, found.child_task_id, userText, taint);
  const { id: subAgentId, child_task_id: childTaskId, name } = found;
  return withFolderState(
    { status: 'started', subAgentId, childTaskId, name, childInput },
    found.workspace_state,
  );
}

/**
 * The child's taint: the request's taint united with the stored inherited_taint of the parent
 * task, so a spawn never launders what the parent task already carries (the parent first).
 */
function childTaintOf(c: pg.PoolClient, input: PrepareSubAgentInput): Promise<string[]> {
  return inheritedTaintOf(c, { parentTaskId: input.taskId }, input.taint ?? []);
}

function createChild(
  c: pg.PoolClient,
  deps: SubAgentDeps,
  ctx: InsertCtx,
  own: readonly string[],
): Promise<string | undefined> {
  const { input, parent, version } = ctx;
  const threadId = childThreadOf(input);
  // A header built from tainted rows makes the reviewer tainted.
  const taint = ctx.review?.tainted === true ? [...new Set([...own, TAINTED_ROWS_LABEL])] : own;
  return createDelegatedTask(c, deps, {
    ...{ row: { id: input.requestId, user_id: input.userId, payload: {} } },
    ...{ recipientAgentId: input.parentAgentId, senderAgentId: input.parentAgentId },
    ...{ parentTaskId: input.taskId, delegationDepth: parent.task.delegationDepth + 1 },
    ...{ hop: parent.task.hop, correlationId: parent.task.correlationId ?? input.taskId },
    ...{ threadId, definitionVersion: version, taint },
  });
}

function insertRow(
  c: pg.PoolClient,
  ctx: InsertCtx,
  ids: { subAgentId: string; rootTaskId: string; childTaskId: string },
): Promise<unknown> {
  const { input, call, parent, model: m, review } = ctx;
  // A reviewer's row names the plan of its review and no plan task.
  const planId = review === undefined ? call.plan_task?.plan : review.planId;
  const depth = (parent.sub?.depth ?? 0) + 1;
  const isolation = effectiveIsolation(call);
  // The folder path is recorded once it is made (prepareSubAgentWorkspace).
  return c.query(INSERT_SUB_AGENT, [
    ...[ids.subAgentId, input.userId, input.parentAgentId, input.taskId],
    ...[ids.rootTaskId, ids.childTaskId],
    ...[parent.sub?.id ?? null, depth, call.name, call.brief],
    ...[JSON.stringify(canonicalTools(call.tools)), JSON.stringify([...call.skills].sort())],
    ...[isolation, null],
    ...[m.tier, m.provider, m.model, m.source, m.complexityHint, m.decisionMs, m.confidence],
    ...[planId ?? null, review === undefined ? (call.plan_task?.task ?? null) : null],
    ...[call.preload_skills === true, review?.reviewId ?? null],
    ...[call.repo ?? null, isolation === 'workspace' ? PENDING : null],
  ]);
}

/**
 * The child's first user text. An ordinary brief is model text and is framed as untrusted data; a
 * review's brief is the header the runtime built itself (its rules must bind), so it is not
 * framed: the model text in it stays inside the header's own data block.
 */
function firstText(ctx: InsertCtx): string {
  const { input, call, parent, review } = ctx;
  return review === undefined ? framedBrief(input, parent.task, call.brief) : call.brief;
}

/**
 * Create the child task and the sub-agent row. A sub-agent with a folder of its own is written
 * 'pending' and its result says so: the parent's workflow has the folder made (activity
 * prepareSubAgentWorkspace) before it starts the child; no VM call happens in this transaction.
 * A reviewer's review is marked running under the new row in the same transaction; a review that
 * is not requested any more ends the transaction (`plan_review_state`).
 */
async function startChild(
  c: pg.PoolClient,
  deps: SubAgentDeps,
  ctx: InsertCtx,
  rootTaskId: string,
  taint: readonly string[],
): Promise<PrepareSubAgentResult> {
  const { input, call } = ctx;
  const childTaskId = await createChild(c, deps, ctx, taint);
  if (childTaskId === undefined) return rejected('sub-agent could not be started');
  const subAgentId = deps.newId();
  await insertRow(c, ctx, { subAgentId, rootTaskId, childTaskId });
  if (ctx.review !== undefined) await c.query(REVIEW_STARTED, [childTaskId]);
  const childInput = childInputOf(input, childTaskId, firstText(ctx), taint);
  const pending = effectiveIsolation(call) === 'workspace' ? { workspace: PENDING } : {};
  return { status: 'started', subAgentId, childTaskId, name: call.name, childInput, ...pending };
}

/**
 * Why the root task may not have one more sub-agent; undefined when it may. The total is checked
 * before the running count: waiting lifts the concurrency limit and never the total.
 */
async function limitRefusal(
  c: pg.PoolClient,
  rootTaskId: string,
  limits: SubAgentLimits,
): Promise<string | undefined> {
  const total = await c.query<{ n: number }>(COUNT_TOTAL, [rootTaskId]);
  if ((total.rows[0]?.n ?? 0) >= limits.maxTotal) return TOTAL_REACHED;
  const running = await c.query<{ n: number }>(COUNT_RUNNING, [rootTaskId]);
  return (running.rows[0]?.n ?? 0) >= limits.maxConcurrent ? LIMIT_REACHED : undefined;
}

/** True when a spawn shares the parent's files in a repo another running sub-agent shares too. */
async function sharedRepoBusy(
  c: pg.PoolClient,
  call: SpawnToolInput,
  rootTaskId: string,
): Promise<boolean> {
  if (call.repo === undefined || effectiveIsolation(call) !== 'none') return false;
  const res = await c.query(SHARED_REPO_RUNNING, [rootTaskId, call.repo]);
  return res.rows.length > 0;
}

/**
 * Lock the root, refuse a second sub-agent sharing the parent's files in the same repo, re-check
 * the total and running counts, refuse a plan task the wave has no room or files for, and insert the task and sub-agent rows. A sub-agent already
 * created for the request is returned before anything else is read.
 */
export async function insertSubAgent(
  c: pg.PoolClient,
  deps: SubAgentDeps,
  ctx: InsertCtx,
): Promise<PrepareSubAgentResult> {
  const { input, parent } = ctx;
  const limits = deps.limits ?? SUB_AGENT_DEFAULTS;
  const rootTaskId = parent.sub?.rootTaskId ?? input.taskId;
  await c.query(LOCK_ROOT, [rootTaskId]);
  const taint = await childTaintOf(c, input);
  const existing = await existingResult(c, input, parent, taint);
  if (existing !== undefined) return existing;
  if (await sharedRepoBusy(c, ctx.call, rootTaskId)) return rejected(SHARED_REPO_BUSY);
  const refusal = await limitRefusal(c, rootTaskId, limits);
  if (refusal !== undefined) return rejected(refusal);
  const width = ctx.waveWidth ?? limits.waveWidth ?? DEFAULT_SUB_AGENT_WAVE_WIDTH;
  const waveFull =
    ctx.review === undefined ? await waveRefusal(c, ctx.call, width, parent) : undefined;
  if (waveFull !== undefined) return rejected(waveFull);
  return startChild(c, deps, ctx, rootTaskId, taint);
}
