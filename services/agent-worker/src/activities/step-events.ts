import { withUserContext } from '@magnet/db';
import { EVENT_TYPES, originField } from '@magnet/runtime-contracts';
import type { RunAgentStepInput, StepModelCallPayload } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { ulid } from 'ulid';
import { withAttachmentMarker } from './attachment-refs.js';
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

/** Ids of the rows one step attempt inserts. */
export type Ids = { userTurnId: string; replyId: string; callId: string };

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

/** Insert the turns and events of a finished step; returns the agent reply id. */
export async function persist(
  client: pg.PoolClient,
  input: RunAgentStepInput,
  result: StepOutcome,
  ids: Ids,
  provenance: Provenance = { taint: [], origin: [] },
): Promise<string> {
  const { taskId } = input;
  if (!(await insertTurns(client, input, result, ids, provenance))) {
    return (await findAgentTurn(client, taskId)) ?? ids.replyId;
  }
  await appendEvents(client, input, result, ids, provenance);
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

/** The step.model_call payload summarising a step's (or one attempt's) model calls. */
function modelCallPayload(input: RunAgentStepInput, result: StepOutcome) {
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
    ...optionalFields(result),
  };
}

async function appendEvents(
  client: pg.PoolClient,
  input: RunAgentStepInput,
  result: StepOutcome,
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
