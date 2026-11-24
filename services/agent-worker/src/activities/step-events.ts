import { withUserContext } from '@magnet/db';
import { EVENT_TYPES, originField } from '@magnet/runtime-contracts';
import type {
  AliveStatus,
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

/** Inserts the user turn alone ($1-$8), for a silent step: it has no agent turn. */
const INSERT_USER_TURN = `INSERT INTO history.interaction_turn
  (id, user_id, thread_id, agent_id, role, content, task_id, taint, origin)
  VALUES ($1, $2, $3, $4, 'user', $5, $6, $7::text[], $8::jsonb)
  ON CONFLICT DO NOTHING RETURNING role`;

/** The silent step.model_call of a task ($1 task, $2 type); the worker may read these (0045). */
const FIND_SILENT_CALL = `SELECT id FROM event_log.event
  WHERE task_id = $1 AND type = $2 AND payload->>'silent' = 'true' LIMIT 1`;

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

/** What an earlier attempt of the step committed: its reply, or (a room turn) its silent end. */
export async function priorResult(
  client: pg.PoolClient,
  input: RunAgentStepInput,
): Promise<StepResult | undefined> {
  const replyEventId = await findAgentTurn(client, input.taskId);
  if (replyEventId !== undefined) return { kind: 'replied', replyEventId };
  if (!isRoomTurn(input)) return undefined;
  const silent = await client.query(FIND_SILENT_CALL, [input.taskId, EVENT_TYPES.stepModelCall]);
  return silent.rows.length > 0 ? { kind: 'silent' } : undefined;
}

/**
 * Persist a silent step in the caller's transaction: the user turn as always, then the step's
 * spend flagged silent (what a retry looks for). Returns the agent turn of an attempt that
 * replied instead, if one did.
 */
export async function persistSilent(
  client: pg.PoolClient,
  input: RunAgentStepInput,
  result: SizedOutcome,
  ids: Ids,
): Promise<string | undefined> {
  const { userId, agentId, taskId, threadId } = input;
  const content = withAttachmentMarker(input.userText, input.attachments);
  const user = await client.query(INSERT_USER_TURN, [
    ...[ids.userTurnId, userId, threadId, agentId, content, taskId],
    ...[input.taint ?? [], JSON.stringify(input.origin ?? [])],
  ]);
  // Another attempt already ended the step and recorded its spend: this one adds nothing.
  if (user.rows.length === 0) return findAgentTurn(client, taskId);
  const payload = JSON.stringify({ ...modelCallPayload(input, result), silent: true });
  const params = [ids.callId, agentId, taskId, EVENT_TYPES.stepModelCall, payload, userId];
  await client.query(INSERT_MODEL_CALL, [...params, EVENT_SOURCE, EVENT_TRUST]);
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
       (id, user_id, thread_id, agent_id, role, content, task_id, taint, origin)
     VALUES ($1, $2, $3, $4, 'user', $5, $6, $9::text[], $10::jsonb),
            ($7, $2, $3, $4, 'agent', $8, $6, $11::text[], $12::jsonb)
     ON CONFLICT DO NOTHING RETURNING role`,
    [
      ...[ids.userTurnId, userId, threadId, agentId, content, taskId, ids.replyId],
      result.text,
      // The user turn holds what woke the task; the agent turn what its replying round ran under.
      ...[input.taint ?? [], JSON.stringify(input.origin ?? [])],
      ...[provenance.taint, JSON.stringify(provenance.origin)],
    ],
  );
  return turns.rows.some((r) => r.role === 'agent');
}

/**
 * Insert the turns and events of a finished step; returns the agent reply id. A routine run with
 * delivery also writes its delivered copy, only in the attempt that inserted the reply.
 */
export async function persist(
  client: pg.PoolClient,
  input: RunAgentStepInput,
  result: SizedOutcome,
  ids: Ids,
  provenance: Provenance = { taint: [], origin: [] },
): Promise<string> {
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
function modelCallPayload(input: RunAgentStepInput, result: SizedOutcome & Partial<CallLog>) {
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
  const call = modelCallPayload(input, result);
  // The replying round's taint rides on the reply so a room @mention wake can carry it on.
  const reply = {
    ...{ taskId, threadId, agentId, text },
    ...(taint.length === 0 ? {} : { taint }),
    ...originField(origin),
  };
  const shared = [agentId, taskId, userId, EVENT_SOURCE, EVENT_TRUST];
  const first = [ids.callId, EVENT_TYPES.stepModelCall, JSON.stringify(call)];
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

/** Notifies the task_alive channel ($1: JSON user_id, task_id and optional status); no event-log row is written. */
const NOTIFY_TASK_ALIVE = "SELECT pg_notify('task_alive', $1)";
/** Gap between liveness pings, well under the browser's 60 s stalled limit. */
export const TASK_ALIVE_INTERVAL_MS = 20_000;
/** A model call that has run longer than this is pinged as `slow`. */
export const SLOW_MODEL_CALL_MS = 60_000;

/**
 * What the running step attempt pings about itself: `retry`, the `retrying` status of a retried
 * attempt until its first model call answers, and `callStartedAt` (the step's clock) while a model
 * call is in flight.
 */
export interface AliveState {
  retry?: AliveStatus;
  callStartedAt?: number;
}

/**
 * The status a ping carries: the retry status while there is one, else `slow` once the model call
 * in flight has run longer than SLOW_MODEL_CALL_MS, else none.
 * @param state - the attempt's alive state.
 * @param now - the step's clock reading.
 * @returns the status, or undefined.
 */
export function aliveStatusOf(state: AliveState, now: number): AliveStatus | undefined {
  if (state.retry !== undefined) return state.retry;
  if (state.callStartedAt === undefined) return undefined;
  const waitingMs = Math.max(0, now - state.callStartedAt);
  return waitingMs > SLOW_MODEL_CALL_MS ? { kind: 'slow', waitingMs } : undefined;
}

/**
 * Send one liveness ping for the step's task as a Postgres NOTIFY, with `status` when given. A
 * failure is logged at warn, never thrown: liveness must not fail or slow a step.
 */
export async function sendTaskAlive(
  deps: ActivityDeps,
  input: RunAgentStepInput,
  status?: AliveStatus,
): Promise<void> {
  const { userId, taskId } = input;
  const payload = { user_id: userId, task_id: taskId, ...(status === undefined ? {} : { status }) };
  try {
    await deps.pool.query(NOTIFY_TASK_ALIVE, [JSON.stringify(payload)]);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    deps.logger?.warn({ taskId, error: message }, 'task_alive.send_failed');
  }
}

/**
 * Ping now and every TASK_ALIVE_INTERVAL_MS until the returned function is called; each ping
 * carries the status `state` gives at that moment (see aliveStatusOf).
 */
export function startTaskAlive(
  deps: ActivityDeps,
  input: RunAgentStepInput,
  state: AliveState = {},
): () => void {
  const clock = deps.now ?? Date.now;
  const ping = () => void sendTaskAlive(deps, input, aliveStatusOf(state, clock()));
  ping();
  const timer = setInterval(ping, TASK_ALIVE_INTERVAL_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
  };
}

/**
 * Deps whose model calls keep `state` current: `callStartedAt` is set while a call is in flight,
 * and the retry status is dropped once a call answers (the provider is serving again).
 * @param deps - the step's dependencies.
 * @param state - the attempt's alive state.
 * @returns the same deps with the model's generate tracked.
 */
export function trackModelCalls(deps: ActivityDeps, state: AliveState): ActivityDeps {
  const clock = deps.now ?? Date.now;
  const generate: ActivityDeps['model']['generate'] = async (req, options) => {
    state.callStartedAt = clock();
    try {
      const reply = await deps.model.generate(req, options);
      state.retry = undefined;
      return reply;
    } finally {
      state.callStartedAt = undefined;
    }
  };
  return { ...deps, model: { ...deps.model, generate } };
}
