import { MessageRole, TaskClass } from '@magnet/guard-proto';
import { withUserContext } from '@magnet/db';
import { EVENT_TYPES } from '@magnet/runtime-contracts';
import type { RunAgentStepInput, WorkerActivities } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { ulid } from 'ulid';

/** Max tokens requested from the model gateway per step. */
export const MAX_TOKENS = 1024;
const EVENT_SOURCE = 'agent-worker';
const EVENT_TRUST = 'untrusted';

/** Appends step.model_call ($6-$8) and agent.reply ($9-$11) sharing agent, task, user, source, trust ($1-$5). */
const INSERT_STEP_EVENTS = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($6, $1, $2, $7, $8, now(), $3, $4, $5), ($9, $1, $2, $10, $11, now(), $3, $4, $5)`;

/** Request sent to the model gateway. */
export interface GenerateRequest {
  userId: string;
  agentId: string;
  taskId: string;
  taskClass: TaskClass;
  system: string;
  messages: { role: MessageRole; text: string }[];
  maxTokens: number;
}

/** Model gateway response. */
export interface GenerateResult {
  text: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
}

/** Dependencies of the worker activities. */
export interface ActivityDeps {
  model: { generate(req: GenerateRequest): Promise<GenerateResult> };
  pool: pg.Pool;
  newId?: () => string;
}

/**
 * Build the model request for a step.
 * @param input - the step input.
 * @returns the gateway request.
 */
export function buildGenerateRequest(input: RunAgentStepInput): GenerateRequest {
  const messages = input.context.turns.map((t) => ({
    role: t.role === 'agent' ? MessageRole.ASSISTANT : MessageRole.USER,
    text: t.text,
  }));
  messages.push({ role: MessageRole.USER, text: input.userText });
  const facts = input.context.memoryItems.map((m) => `- ${m.content}`).join('\n');
  return {
    userId: input.userId,
    agentId: input.agentId,
    taskId: input.taskId,
    taskClass: input.modelClass === 'triage' ? TaskClass.TRIAGE : TaskClass.COORDINATOR,
    system: facts === '' ? input.instructions : `${input.instructions}\n\nKnown facts:\n${facts}`,
    messages,
    maxTokens: MAX_TOKENS,
  };
}

type Ids = { userTurnId: string; replyId: string; callId: string };

async function findAgentTurn(client: pg.PoolClient, taskId: string): Promise<string | undefined> {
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
  result: GenerateResult,
  ids: Ids,
): Promise<boolean> {
  const { userId, agentId, taskId, threadId } = input;
  const turns = await client.query<{ role: string }>(
    `INSERT INTO history.interaction_turn (id, user_id, thread_id, agent_id, role, content, task_id)
     VALUES ($1, $2, $3, $4, 'user', $5, $6), ($7, $2, $3, $4, 'agent', $8, $6)
     ON CONFLICT DO NOTHING RETURNING role`,
    [ids.userTurnId, userId, threadId, agentId, input.userText, taskId, ids.replyId, result.text],
  );
  return turns.rows.some((r) => r.role === 'agent');
}

async function persist(
  client: pg.PoolClient,
  input: RunAgentStepInput,
  result: GenerateResult,
  ids: Ids,
): Promise<string> {
  const { taskId } = input;
  if (!(await insertTurns(client, input, result, ids))) {
    return (await findAgentTurn(client, taskId)) ?? ids.replyId;
  }
  await appendEvents(client, input, result, ids);
  return ids.replyId;
}

async function appendEvents(
  client: pg.PoolClient,
  input: RunAgentStepInput,
  result: GenerateResult,
  ids: Ids,
): Promise<void> {
  const { userId, agentId, taskId, threadId } = input;
  const { model, inputTokens, outputTokens, text } = result;
  const call = { taskId, model, inputTokens, outputTokens };
  const reply = { taskId, threadId, agentId, text };
  const shared = [agentId, taskId, userId, EVENT_SOURCE, EVENT_TRUST];
  const first = [ids.callId, EVENT_TYPES.stepModelCall, JSON.stringify(call)];
  const second = [ids.replyId, EVENT_TYPES.agentReply, JSON.stringify(reply)];
  await client.query(INSERT_STEP_EVENTS, [...shared, ...first, ...second]);
}

/**
 * Create the worker activities. The agent turn id equals the agent.reply event
 * id because the worker role cannot SELECT from event_log.event. Re-running a
 * task after a committed run returns the existing reply id (idempotent).
 * @param deps - model client, pool and optional id generator.
 * @returns the activity implementations.
 */
export function createActivities(deps: ActivityDeps): WorkerActivities {
  const newId = deps.newId ?? ulid;
  return {
    async runAgentStep(input) {
      const existing = await withUserContext(deps.pool, input.userId, (c) =>
        findAgentTurn(c, input.taskId),
      );
      if (existing !== undefined) return { kind: 'replied', replyEventId: existing };
      const result = await deps.model.generate(buildGenerateRequest(input));
      const ids = { userTurnId: newId(), replyId: newId(), callId: ulid() };
      const replyEventId = await withUserContext(deps.pool, input.userId, (c) =>
        persist(c, input, result, ids),
      );
      return { kind: 'replied', replyEventId };
    },
  };
}
