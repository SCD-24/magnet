import { withUserContext } from '@magnet/db';
import { EVENT_TYPES, originField } from '@magnet/runtime-contracts';
import type {
  RunAgentStepInput,
  StepModelCallPayload,
  StepResult,
} from '@magnet/runtime-contracts';
import type pg from 'pg';
import { ulid } from 'ulid';
import { withAttachmentMarker } from './attachment-refs.js';
import { callLogUsageFields, type CallLog } from './call-log.js';
import { NO_REPLY_SENTINEL } from './prompt-context.js';
import type { PromptSize } from './prompt-parts.js';
import { writeDeliveredCopy } from './routine-delivery-copy.js';
import type { ActivityDeps, GenerateResult } from './step.js';
import type { Provenance } from './taint.js';
import { hasUsage, modelUsageOf } from './usage.js';
import type { StepOutcome, UsageTotal } from './usage.js';

export {
  SLOW_MODEL_CALL_MS,
  TASK_ALIVE_INTERVAL_MS,
  aliveStatusOf,
  sendTaskAlive,
  startTaskAlive,
  trackModelCalls,
} from './task-alive.js';
export type { AliveState } from './task-alive.js';

/** Source of the events the worker writes. */
export const EVENT_SOURCE = 'agent-worker';
/** Trust of the events the worker writes. */
export const EVENT_TRUST = 'untrusted';

/** Appends step.model_call ($6-$8) and agent.reply ($9-$11) sharing agent, task, user, source, trust ($1-$5). */
const INSERT_STEP_EVENTS = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($6, $1, $2, $7, $8, now(), $3, $4, $5), ($9, $1, $2, $10, $11, now(), $3, $4, $5)`;

/** Appends one step.model_call ($1-$8: id, agent, task, type, payload, user, source, trust). */
const INSERT_MODEL_CALL = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, $4, $5, now(), $6, $7, $8)`;

/** Inserts the user turn alone ($1-$9), for a silent step: it has no agent turn. */
const INSERT_USER_TURN = `INSERT INTO history.interaction_turn
  (id, user_id, thread_id, agent_id, role, content, task_id, taint, origin, taint_complete)
  VALUES ($1, $2, $3, $4, 'user', $5, $6, $7::text[], $8::jsonb, $9)
  ON CONFLICT DO NOTHING RETURNING role`;

/** The silent step.model_call of a task ($1 task, $2 type); the worker may read these (0045). */
const FIND_SILENT_CALL = `SELECT id FROM event_log.event
  WHERE task_id = $1 AND type = $2 AND payload->>'silent' = 'true' LIMIT 1`;

/**
 * Serialises the attempts that end one side question ($1 task) until the transaction ends: it has
 * no turn whose unique key stops a second write, so a retry overlapping a slow commit waits here,
 * then finds the first one's spend.
 */
const LOCK_SIDE_END = "SELECT pg_advisory_xact_lock(hashtextextended('side-end:' || $1, 0))";

/** The flagged step.model_call of a side question ($1 task, $2 type), with the reply it names. */
const FIND_SIDE_CALL = `SELECT payload->>'replyEventId' AS reply FROM event_log.event
  WHERE task_id = $1 AND type = $2 AND payload->>'side' = 'true' LIMIT 1`;

/**
 * A step's outcome with the prompt size of its attempt's first model call, when there was one, and
 * whether it ended at the tool-round cap (its reply came from the wrap-up call).
 */
type SizedOutcome = StepOutcome & { promptSize?: PromptSize; endedAtToolCap?: true };

/**
 * Ids of the rows one step attempt inserts. `deliveryId`, of a routine run's delivered copy, comes
 * after `replyId` from the same monotonic factory so the copy sorts after the run reply; without
 * it no copy is written.
 */
export type Ids = { userTurnId: string; replyId: string; callId: string; deliveryId?: string };

/** The id of the task's agent turn, if one was already inserted. */
export async function findAgentTurn(
  client: pg.PoolClient,
  taskId: string,
): Promise<string | undefined> {
  const prior = await client.query<{ id: string }>(
    "SELECT id FROM history.interaction_turn WHERE task_id = $1 AND role = 'agent'",
    [taskId],
  );
  return prior.rows[0]?.id;
}

/** Whether the step is a room turn (it has room members), the only kind told to stay silent. */
function isRoomTurn(input: RunAgentStepInput): boolean {
  return (input.context.roomMembers?.length ?? 0) > 0;
}

/** Whether a final reply is a room turn's no-reply sentinel: nothing is posted for it. */
export function isSilentReply(input: RunAgentStepInput, text: string): boolean {
  return isRoomTurn(input) && text.trim() === NO_REPLY_SENTINEL;
}

/**
 * What an earlier attempt of a side question committed. It writes no turns, so its flagged
 * step.model_call (the only event the worker may read, 0045) names its reply, or none when silent.
 */
async function priorSide(client: pg.PoolClient, taskId: string): Promise<StepResult | undefined> {
  const found = await client.query<{ reply: string | null }>(FIND_SIDE_CALL, [
    taskId,
    EVENT_TYPES.stepModelCall,
  ]);
  const row = found.rows[0];
  if (row === undefined) return undefined;
  return row.reply === null ? { kind: 'silent' } : { kind: 'replied', replyEventId: row.reply };
}

/** What an earlier attempt of the step committed: its reply, or (a room turn) its silent end. */
export async function priorResult(
  client: pg.PoolClient,
  input: RunAgentStepInput,
): Promise<StepResult | undefined> {
  if (input.side === true) return priorSide(client, input.taskId);
  const replyEventId = await findAgentTurn(client, input.taskId);
  if (replyEventId !== undefined) return { kind: 'replied', replyEventId };
  if (!isRoomTurn(input)) return undefined;
  const silent = await client.query(FIND_SILENT_CALL, [input.taskId, EVENT_TYPES.stepModelCall]);
  return silent.rows.length > 0 ? { kind: 'silent' } : undefined;
}

/** The ids a step.model_call is recorded under; an empty `taskId` is a call outside a task. */
type CallScope = Pick<RunAgentStepInput, 'userId' | 'agentId' | 'taskId'>;

/** Append one step.model_call with `payload` under `callId`. */
export async function insertModelCall(
  client: pg.PoolClient,
  input: CallScope,
  callId: string,
  payload: object,
): Promise<void> {
  const { userId, agentId, taskId } = input;
  const task = taskId === '' ? null : taskId;
  const params = [callId, agentId, task, EVENT_TYPES.stepModelCall, JSON.stringify(payload)];
  await client.query(INSERT_MODEL_CALL, [...params, userId, EVENT_SOURCE, EVENT_TRUST]);
}

/** What an earlier attempt of the side question committed, read under the side-end lock. */
async function lockedPriorSide(
  client: pg.PoolClient,
  taskId: string,
): Promise<StepResult | undefined> {
  await client.query(LOCK_SIDE_END, [taskId]);
  return priorSide(client, taskId);
}

/** A silent side question: no turn, only its spend flagged silent and side (unless already recorded). */
async function persistSideSilent(
  client: pg.PoolClient,
  input: RunAgentStepInput,
  result: SizedOutcome,
  ids: Ids,
): Promise<string | undefined> {
  const prior = await lockedPriorSide(client, input.taskId);
  if (prior !== undefined) return prior.kind === 'replied' ? prior.replyEventId : undefined;
  const payload = { ...modelCallPayload(input, result), silent: true, side: true };
  await insertModelCall(client, input, ids.callId, payload);
  return undefined;
}

/**
 * Persist a silent step in the caller's transaction: the user turn as always (none for a side
 * question), then the step's spend flagged silent (what a retry looks for). Returns the agent turn
 * of an attempt that replied instead, if one did. The user turn's `taint_complete` is the waking
 * turn's own (`input.taintComplete`, set only for a human message); absent means false.
 */
export async function persistSilent(
  client: pg.PoolClient,
  input: RunAgentStepInput,
  result: SizedOutcome,
  ids: Ids,
): Promise<string | undefined> {
  if (input.side === true) return persistSideSilent(client, input, result, ids);
  const { userId, agentId, taskId, threadId } = input;
  const content = withAttachmentMarker(input.userText, input.attachments);
  const user = await client.query(INSERT_USER_TURN, [
    ...[ids.userTurnId, userId, threadId, agentId, content, taskId],
    ...[input.taint ?? [], JSON.stringify(input.origin ?? []), input.taintComplete === true],
  ]);
  // Another attempt already ended the step and recorded its spend: this one adds nothing.
  if (user.rows.length === 0) return findAgentTurn(client, taskId);
  await insertModelCall(client, input, ids.callId, {
    ...modelCallPayload(input, result),
    silent: true,
  });
  return undefined;
}

/** Insert both turns; true when this attempt inserted the agent row. */
async function insertTurns(
  client: pg.PoolClient,
  input: RunAgentStepInput,
  result: StepOutcome,
  ids: Ids,
  provenance: Provenance,
): Promise<boolean> {
  const { userId, agentId, taskId, threadId } = input;
  const content = withAttachmentMarker(input.userText, input.attachments);
  const turns = await client.query<{ role: string }>(
    `INSERT INTO history.interaction_turn
       (id, user_id, thread_id, agent_id, role, content, task_id, taint, origin, taint_complete)
     VALUES ($1, $2, $3, $4, 'user', $5, $6, $9::text[], $10::jsonb, $13),
            ($7, $2, $3, $4, 'agent', $8, $6, $11::text[], $12::jsonb, $14)
     ON CONFLICT DO NOTHING RETURNING role`,
    [
      ...[ids.userTurnId, userId, threadId, agentId, content, taskId, ids.replyId],
      result.text,
      // The user turn holds what woke the task; the agent turn what its replying round ran under.
      ...[input.taint ?? [], JSON.stringify(input.origin ?? [])],
      ...[provenance.taint, JSON.stringify(provenance.origin)],
      // The user turn's labels are the inherited ones: complete only when the waking turn says so
      // (a human message). The agent turn's are the round's: complete only when every input was.
      ...[input.taintComplete === true, provenance.taintComplete],
    ],
  );
  return turns.rows.some((r) => r.role === 'agent');
}

/**
 * A side question's reply: its events only, both flagged side, and no turn, so it stays out of
 * the thread history. A retry that finds the flagged spend returns the reply it names.
 */
async function persistSide(
  client: pg.PoolClient,
  input: RunAgentStepInput,
  result: SizedOutcome,
  ids: Ids,
  provenance: Provenance,
): Promise<string> {
  const prior = await lockedPriorSide(client, input.taskId);
  if (prior?.kind === 'replied') return prior.replyEventId;
  await appendEvents(client, input, result, ids, provenance);
  return ids.replyId;
}

/**
 * Insert the turns and events of a finished step; returns the agent reply id. A routine run with
 * delivery also writes its delivered copy, only in the attempt that inserted the reply. A side
 * question writes no turns (see persistSide).
 */
export async function persist(
  client: pg.PoolClient,
  input: RunAgentStepInput,
  result: SizedOutcome,
  ids: Ids,
  provenance: Provenance = { taint: [], origin: [], taintComplete: false },
): Promise<string> {
  if (input.side === true) return persistSide(client, input, result, ids, provenance);
  const { taskId } = input;
  if (!(await insertTurns(client, input, result, ids, provenance))) {
    return (await findAgentTurn(client, taskId)) ?? ids.replyId;
  }
  await appendEvents(client, input, result, ids, provenance);
  if (ids.deliveryId !== undefined) {
    const reply = { text: result.text, replyId: ids.replyId };
    await writeDeliveredCopy(client, input, reply, ids.deliveryId, provenance);
  }
  return ids.replyId;
}

/** Cost fields of step.model_call; empty when the gateway reported no pricing flag. */
function costFields(
  result: GenerateResult,
): Pick<StepModelCallPayload, 'costUsdMicros' | 'pricingKnown'> {
  if (result.pricingKnown === undefined) return {};
  // int64 micros are far below 2^53, and bigint cannot be JSON-serialised.
  return { costUsdMicros: Number(result.costUsdMicros ?? 0), pricingKnown: result.pricingKnown };
}

/** Cost, estimate and failover fields of step.model_call; each is absent when not reported. */
function optionalFields(result: GenerateResult): Partial<StepModelCallPayload> {
  const failover = result.fallbackFrom ? { fallbackFrom: result.fallbackFrom } : {};
  const estimated = result.costEstimated ? { costEstimated: true } : {};
  return { ...costFields(result), ...estimated, ...failover };
}

/** The call-log fields of step.model_call: `callLog` when it has entries, `callLogDropped` when above 0. */
function callLogFields(result: Partial<CallLog>): Partial<StepModelCallPayload> {
  const { callLog = [], callLogDropped = 0 } = result;
  return callLogUsageFields({ callLog, callLogDropped });
}

/**
 * The step.model_call payload summarising a step's (or one attempt's) model calls and their log,
 * with `promptSize` (characters per prompt part of the attempt's first call) when it was measured
 * and `endedAtToolCap: true` when the step ran out of tool rounds.
 */
export function modelCallPayload(input: CallScope, result: SizedOutcome & Partial<CallLog>) {
  const { taskId } = input;
  const { model, inputTokens, outputTokens, provider = '' } = result;
  const { cacheReadTokens = 0, cacheWriteTokens = 0 } = result;
  // A reply that carries no per-model breakdown is a single provider call.
  const calls = result.calls ?? 1;
  const byModel = result.byModel ?? [modelUsageOf(result, calls)];
  return {
    taskId,
    model,
    provider,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    calls,
    byModel,
    ...callLogFields(result),
    ...optionalFields(result),
    ...(result.promptSize === undefined ? {} : { promptSize: { ...result.promptSize } }),
    ...(result.endedAtToolCap === true ? { endedAtToolCap: true } : {}),
  };
}

async function appendEvents(
  client: pg.PoolClient,
  input: RunAgentStepInput,
  result: SizedOutcome,
  ids: Ids,
  { taint, origin }: Provenance,
): Promise<void> {
  const { userId, agentId, taskId, threadId } = input;
  const { text } = result;
  const side = input.side === true ? { side: true } : {};
  // A side question's spend names its reply: it is what a retry finds (it has no agent turn).
  const call = { ...modelCallPayload(input, result), ...side };
  const sideCall = input.side === true ? { replyEventId: ids.replyId } : {};
  // The replying round's taint rides on the reply so a room @mention wake can carry it on.
  const reply = {
    ...{ taskId, threadId, agentId, text },
    ...(taint.length === 0 ? {} : { taint }),
    ...originField(origin),
    ...side,
  };
  const shared = [agentId, taskId, userId, EVENT_SOURCE, EVENT_TRUST];
  const first = [ids.callId, EVENT_TYPES.stepModelCall, JSON.stringify({ ...call, ...sideCall })];
  const second = [ids.replyId, EVENT_TYPES.agentReply, JSON.stringify(reply)];
  await client.query(INSERT_STEP_EVENTS, [...shared, ...first, ...second]);
}

/**
 * Record the model calls of an attempt that failed, so their spend still counts against the
 * budget. A retryable failure records only this attempt's own calls (the retry carries the
 * resumed usage again); a terminal one also records the usage carried from earlier attempts,
 * which would otherwise be lost. Never masks the original failure.
 */
export async function recordFailedUsage(
  deps: ActivityDeps,
  input: RunAgentStepInput,
  usage: UsageTotal,
): Promise<void> {
  if (!hasUsage(usage)) return;
  const { userId, agentId, taskId } = input;
  const payload = JSON.stringify(modelCallPayload(input, { ...usage, text: '' }));
  const params = [ulid(), agentId, taskId, EVENT_TYPES.stepModelCall, payload, userId];
  try {
    await withUserContext(deps.pool, userId, (c) =>
      c.query(INSERT_MODEL_CALL, [...params, EVENT_SOURCE, EVENT_TRUST]),
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    deps.logger?.warn({ taskId, agentId, error: message }, 'budget.record_failed_usage_failed');
  }
}
