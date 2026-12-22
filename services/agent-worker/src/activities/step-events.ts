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

export const EVENT_SOURCE = 'agent-worker';
export const EVENT_TRUST = 'untrusted';

const INSERT_STEP_EVENTS = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($6, $1, $2, $7, $8, now(), $3, $4, $5), ($9, $1, $2, $10, $11, now(), $3, $4, $5)`;

const INSERT_MODEL_CALL = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, $4, $5, now(), $6, $7, $8)`;

const INSERT_USER_TURN = `INSERT INTO history.interaction_turn
  (id, user_id, thread_id, agent_id, role, content, task_id, taint, origin, taint_complete)
  VALUES ($1, $2, $3, $4, 'user', $5, $6, $7::text[], $8::jsonb, $9)
  ON CONFLICT DO NOTHING RETURNING role`;

const INSERT_AGENT_TURN = `INSERT INTO history.interaction_turn
  (id, user_id, thread_id, agent_id, role, content, task_id, taint, origin, taint_complete)
  VALUES ($1, $2, $3, $4, 'agent', $5, $6, $7::text[], $8::jsonb, $9)
  ON CONFLICT DO NOTHING RETURNING role`;

const FIND_SILENT_CALL = `SELECT id FROM event_log.event
  WHERE task_id = $1 AND type = $2 AND payload->>'silent' = 'true' LIMIT 1`;

const LOCK_SILENT_END = "SELECT pg_advisory_xact_lock(hashtextextended('silent-end:' || $1, 0))";

const LOCK_SIDE_END = "SELECT pg_advisory_xact_lock(hashtextextended('side-end:' || $1, 0))";

const FIND_SIDE_CALL = `SELECT payload->>'replyEventId' AS reply FROM event_log.event
  WHERE task_id = $1 AND type = $2 AND payload->>'side' = 'true' LIMIT 1`;

type SizedOutcome = StepOutcome & { promptSize?: PromptSize; endedAtToolCap?: true };

export type Ids = { userTurnId: string; replyId: string; callId: string; deliveryId?: string };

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

export function isRoomTurn(input: RunAgentStepInput): boolean {
  return (input.context.roomMembers?.length ?? 0) > 0;
}

export function isSilentReply(input: RunAgentStepInput, text: string): boolean {
  return isRoomTurn(input) && text.trim() === NO_REPLY_SENTINEL;
}

async function priorSide(client: pg.PoolClient, taskId: string): Promise<StepResult | undefined> {
  const found = await client.query<{ reply: string | null }>(FIND_SIDE_CALL, [
    taskId,
    EVENT_TYPES.stepModelCall,
  ]);
  const row = found.rows[0];
  if (row === undefined) return undefined;
  return row.reply === null ? { kind: 'silent' } : { kind: 'replied', replyEventId: row.reply };
}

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

type CallScope = Pick<RunAgentStepInput, 'userId' | 'agentId' | 'taskId'>;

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

async function lockedPriorSide(
  client: pg.PoolClient,
  taskId: string,
): Promise<StepResult | undefined> {
  await client.query(LOCK_SIDE_END, [taskId]);
  return priorSide(client, taskId);
}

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

async function insertUserTurn(client: pg.PoolClient, input: RunAgentStepInput, ids: Ids) {
  const { userId, agentId, taskId, threadId } = input;
  const content = withAttachmentMarker(input.userText, input.attachments);
  await client.query(INSERT_USER_TURN, [
    ...[ids.userTurnId, userId, threadId, agentId, content, taskId],
    ...[input.taint ?? [], JSON.stringify(input.origin ?? []), input.taintComplete === true],
  ]);
}

export async function persistSilent(
  client: pg.PoolClient,
  input: RunAgentStepInput,
  result: SizedOutcome,
  ids: Ids,
): Promise<string | undefined> {
  if (input.side === true) return persistSideSilent(client, input, result, ids);
  const { taskId } = input;
  await client.query(LOCK_SILENT_END, [taskId]);
  const replied = await findAgentTurn(client, taskId);
  if (replied !== undefined) return replied;
  const silent = await client.query(FIND_SILENT_CALL, [taskId, EVENT_TYPES.stepModelCall]);
  if (silent.rows.length > 0) return undefined;
  if (input.omitUserTurn !== true) await insertUserTurn(client, input, ids);
  await insertModelCall(client, input, ids.callId, {
    ...modelCallPayload(input, result),
    silent: true,
  });
  return undefined;
}

const INSERT_BOTH_TURNS = `INSERT INTO history.interaction_turn
    (id, user_id, thread_id, agent_id, role, content, task_id, taint, origin, taint_complete)
  VALUES ($1, $2, $3, $4, 'user', $5, $6, $9::text[], $10::jsonb, $13),
         ($7, $2, $3, $4, 'agent', $8, $6, $11::text[], $12::jsonb, $14)
  ON CONFLICT DO NOTHING RETURNING role`;

async function insertTurns(
  client: pg.PoolClient,
  input: RunAgentStepInput,
  result: StepOutcome,
  ids: Ids,
  provenance: Provenance,
): Promise<boolean> {
  const { userId, agentId, taskId, threadId } = input;
  if (input.omitUserTurn === true) {
    const turns = await client.query<{ role: string }>(INSERT_AGENT_TURN, [
      ...[ids.replyId, userId, threadId, agentId, result.text, taskId],
      ...[provenance.taint, JSON.stringify(provenance.origin), provenance.taintComplete],
    ]);
    return turns.rows.some((r) => r.role === 'agent');
  }
  const content = withAttachmentMarker(input.userText, input.attachments);
  const turns = await client.query<{ role: string }>(INSERT_BOTH_TURNS, [
    ...[ids.userTurnId, userId, threadId, agentId, content, taskId, ids.replyId, result.text],
    ...[input.taint ?? [], JSON.stringify(input.origin ?? [])],
    ...[provenance.taint, JSON.stringify(provenance.origin)],
    ...[input.taintComplete === true, provenance.taintComplete],
  ]);
  return turns.rows.some((r) => r.role === 'agent');
}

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

function costFields(
  result: GenerateResult,
): Pick<StepModelCallPayload, 'costUsdMicros' | 'pricingKnown'> {
  if (result.pricingKnown === undefined) return {};
  return { costUsdMicros: Number(result.costUsdMicros ?? 0), pricingKnown: result.pricingKnown };
}

function optionalFields(result: GenerateResult): Partial<StepModelCallPayload> {
  const failover = result.fallbackFrom ? { fallbackFrom: result.fallbackFrom } : {};
  const estimated = result.costEstimated ? { costEstimated: true } : {};
  return { ...costFields(result), ...estimated, ...failover };
}

function callLogFields(result: Partial<CallLog>): Partial<StepModelCallPayload> {
  const { callLog = [], callLogDropped = 0 } = result;
  return callLogUsageFields({ callLog, callLogDropped });
}

export function modelCallPayload(input: CallScope, result: SizedOutcome & Partial<CallLog>) {
  const { taskId } = input;
  const { model, inputTokens, outputTokens, provider = '' } = result;
  const { cacheReadTokens = 0, cacheWriteTokens = 0 } = result;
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
  const call = { ...modelCallPayload(input, result), ...side };
  const sideCall = input.side === true ? { replyEventId: ids.replyId } : {};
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
