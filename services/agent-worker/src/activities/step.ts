import { MessageRole, TaskClass } from '@magnet/guard-proto';
import { withUserContext } from '@magnet/db';
import { EVENT_TYPES } from '@magnet/runtime-contracts';
import type {
  ModelBlock,
  ModelMessage,
  RunAgentStepInput,
  StepModelCallPayload,
  StepResult,
  WorkerActivities,
} from '@magnet/runtime-contracts';
import { Code, ConnectError } from '@connectrpc/connect';
import { ApplicationFailure } from '@temporalio/activity';
import type pg from 'pg';
import { ulid } from 'ulid';
import type { ComputerClient } from '../computer/client.js';
import type { GuardClient } from '../guard/client.js';
import { resumePending, runToolUses, toModelBlocks } from './tools.js';
import type { ResponseBlock, ToolContext, ToolUseBlock } from './tools.js';

/** Max tokens requested from the model gateway per step. */
export const MAX_TOKENS = 1024;
/** Max model calls per step. */
export const MAX_TOOL_ROUNDS = 8;
const TOO_MANY_ROUNDS_TEXT = 'I stopped after too many tool calls without reaching an answer.';
/** Temporal failure type when the user has no usable model provider. */
export const MODEL_PROVIDER_NOT_CONNECTED = 'ModelProviderNotConnected';
const EVENT_SOURCE = 'agent-worker';
const EVENT_TRUST = 'untrusted';

/** Appends step.model_call ($6-$8) and agent.reply ($9-$11) sharing agent, task, user, source, trust ($1-$5). */
const INSERT_STEP_EVENTS = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($6, $1, $2, $7, $8, now(), $3, $4, $5), ($9, $1, $2, $10, $11, now(), $3, $4, $5)`;

/** Content block sent to the gateway. */
export type BlockInit =
  | { block: { case: 'text'; value: string } }
  | { block: { case: 'toolUse'; value: { id: string; name: string; inputJson: string } } }
  | {
      block: {
        case: 'toolResult';
        value: { toolUseId: string; content: string; isError: boolean };
      };
    };

/** Request sent to the model gateway. */
export interface GenerateRequest {
  userId: string;
  agentId: string;
  taskId: string;
  taskClass: TaskClass;
  system: string;
  provider: string;
  model: string;
  context: string;
  messages: { role: MessageRole; text: string; blocks?: BlockInit[] }[];
  maxTokens: number;
  tools: { name: string; description: string; inputSchemaJson: string }[];
}

/** Model gateway response. */
export interface GenerateResult {
  text: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  provider?: string;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  blocks?: ResponseBlock[];
  stopReason?: string;
  /** Call cost in micro-dollars (gRPC int64 arrives as bigint); absent from older gateways. */
  costUsdMicros?: bigint | number;
  /** True when catalogue pricing was available to compute costUsdMicros. */
  pricingKnown?: boolean;
  /** provider:model of the class default that was unavailable before this reply's provider served it. */
  fallbackFrom?: string;
}

/** Dependencies of the worker activities. */
export interface ActivityDeps {
  model: { generate(req: GenerateRequest): Promise<GenerateResult> };
  pool: pg.Pool;
  newId?: () => string;
  newRequestId?: () => string;
  guardClientFor?: (agentId: string) => GuardClient;
  /** Carries out ALLOWed computer actions; absent when COMPUTER_URL is unset. */
  computerClient?: ComputerClient;
}

function toBlockInit(b: ModelBlock): BlockInit {
  if (b.type === 'text') return { block: { case: 'text', value: b.text } };
  if (b.type === 'tool_use') {
    const value = { id: b.id, name: b.name, inputJson: JSON.stringify(b.input) };
    return { block: { case: 'toolUse', value } };
  }
  const { toolUseId, content, isError } = b;
  return { block: { case: 'toolResult', value: { toolUseId, content, isError } } };
}

function toChatMessage(m: ModelMessage): GenerateRequest['messages'][number] {
  const role = m.role === 'assistant' ? MessageRole.ASSISTANT : MessageRole.USER;
  const only = m.blocks.length === 1 ? m.blocks[0] : undefined;
  if (only?.type === 'text') return { role, text: only.text };
  return { role, text: '', blocks: m.blocks.map(toBlockInit) };
}

function initialMessages(input: RunAgentStepInput): ModelMessage[] {
  const turns = input.context.turns.map((t) => ({
    role: t.role === 'agent' ? ('assistant' as const) : ('user' as const),
    blocks: [{ type: 'text' as const, text: t.text }],
  }));
  return [...turns, { role: 'user', blocks: [{ type: 'text', text: input.userText }] }];
}

/**
 * Build the model request for a step.
 * @param input - the step input.
 * @param messages - conversation so far; defaults to the resume state or the fresh context.
 * @returns the gateway request.
 */
export function buildGenerateRequest(
  input: RunAgentStepInput,
  messages: ModelMessage[] = input.resume?.messages ?? initialMessages(input),
): GenerateRequest {
  const facts = input.context.memoryItems.map((m) => `- ${m.content}`).join('\n');
  const context = facts === '' ? '' : `Known facts:\n${facts}`;
  return {
    userId: input.userId,
    agentId: input.agentId,
    taskId: input.taskId,
    taskClass: input.modelClass === 'triage' ? TaskClass.TRIAGE : TaskClass.COORDINATOR,
    system: input.instructions,
    provider: input.model?.provider ?? '',
    model: input.model?.id ?? '',
    context,
    messages: messages.map(toChatMessage),
    maxTokens: MAX_TOKENS,
    tools: input.tools.map((t) => ({
      name: t.modelName,
      description: t.description,
      inputSchemaJson: JSON.stringify(t.inputSchema),
    })),
  };
}

type Ids = { userTurnId: string; replyId: string; callId: string };
type Suspended = Extract<
  StepResult,
  { kind: 'awaiting_approval' | 'awaiting_control' | 'agent_messages' }
>;
type Loop = { kind: 'final'; result: GenerateResult } | Suspended;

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

/** Cost fields of step.model_call; empty when the gateway reported no pricing flag. */
function costFields(
  result: GenerateResult,
): Pick<StepModelCallPayload, 'costUsdMicros' | 'pricingKnown'> {
  if (result.pricingKnown === undefined) return {};
  // int64 micros are far below 2^53, and bigint cannot be JSON-serialised.
  return { costUsdMicros: Number(result.costUsdMicros ?? 0), pricingKnown: result.pricingKnown };
}

/** Cost and failover fields of step.model_call; each is absent when the gateway reported none. */
function optionalFields(result: GenerateResult): Partial<StepModelCallPayload> {
  const failover = result.fallbackFrom ? { fallbackFrom: result.fallbackFrom } : {};
  return { ...costFields(result), ...failover };
}

async function appendEvents(
  client: pg.PoolClient,
  input: RunAgentStepInput,
  result: GenerateResult,
  ids: Ids,
): Promise<void> {
  const { userId, agentId, taskId, threadId } = input;
  const { model, inputTokens, outputTokens, text, provider = '' } = result;
  const { cacheReadTokens = 0, cacheWriteTokens = 0 } = result;
  const call = {
    taskId,
    model,
    provider,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    ...optionalFields(result),
  };
  const reply = { taskId, threadId, agentId, text };
  const shared = [agentId, taskId, userId, EVENT_SOURCE, EVENT_TRUST];
  const first = [ids.callId, EVENT_TYPES.stepModelCall, JSON.stringify(call)];
  const second = [ids.replyId, EVENT_TYPES.agentReply, JSON.stringify(reply)];
  await client.query(INSERT_STEP_EVENTS, [...shared, ...first, ...second]);
}

function toolContext(deps: ActivityDeps, input: RunAgentStepInput): ToolContext {
  const unavailable = (): GuardClient => {
    throw ApplicationFailure.nonRetryable('Guard is not configured', 'GuardNotConfigured');
  };
  return {
    taskId: input.taskId,
    userId: input.userId,
    agentId: input.agentId,
    definitionVersion: input.definitionVersion,
    tools: input.tools,
    guardFor: deps.guardClientFor ?? unavailable,
    ...(deps.computerClient === undefined ? {} : { computer: deps.computerClient }),
    newRequestId: deps.newRequestId ?? ulid,
    unattended: input.unattended === true,
  };
}

async function startMessages(ctx: ToolContext, input: RunAgentStepInput): Promise<ModelMessage[]> {
  if (input.resume === undefined) return initialMessages(input);
  const messages = [...input.resume.messages];
  const results = [
    ...(await resumePending(ctx, input.resume.pending)),
    ...(input.resume.completed ?? []),
  ];
  const last = messages[messages.length - 1];
  if (results.length === 0) return messages;
  if (last?.role === 'user') {
    messages[messages.length - 1] = { ...last, blocks: [...last.blocks, ...results] };
  } else {
    messages.push({ role: 'user', blocks: results });
  }
  return messages;
}

async function toolRound(
  ctx: ToolContext,
  messages: ModelMessage[],
  blocks: ModelBlock[],
  uses: ToolUseBlock[],
): Promise<Suspended | undefined> {
  messages.push({ role: 'assistant', blocks });
  const done = await runToolUses(ctx, uses);
  if (done.results.length > 0) messages.push({ role: 'user', blocks: done.results });
  const state = { messages, pending: done.pending };
  if (done.messageCalls.length > 0) {
    return {
      kind: 'agent_messages',
      calls: done.messageCalls,
      approvalIds: done.approvalIds,
      state,
    };
  }
  if (done.pending.length === 0) return undefined;
  if (done.approvalIds.length === 0) return { kind: 'awaiting_control', state };
  return { kind: 'awaiting_approval', approvalIds: done.approvalIds, state };
}

/** Once an action ran, failures become non-retryable so no retry re-proposes it. */
async function guarded<T>(ctx: ToolContext, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (ctx.executed !== true) throw err;
    if (err instanceof ApplicationFailure && err.nonRetryable) throw err;
    // An action already ran; a retry would re-propose it under a new request id.
    const message = err instanceof Error ? err.message : String(err);
    throw ApplicationFailure.nonRetryable(message, 'ToolStepFailedAfterExecution');
  }
}

/** Running totals of a step's model calls; cost fields stay unset until a call reports. */
interface UsageTotal extends Omit<GenerateResult, 'text'> {
  provider: string;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/** Zeroed token totals for a step's model calls. */
function emptyUsage(): UsageTotal {
  return {
    model: '',
    provider: '',
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
}

/** Fold one model reply into the totals; model/provider track the latest non-empty value. */
function addUsage(total: UsageTotal, res: GenerateResult): void {
  total.model = res.model;
  total.provider = res.provider || total.provider;
  if (res.fallbackFrom) total.fallbackFrom = res.fallbackFrom;
  total.inputTokens += res.inputTokens;
  total.outputTokens += res.outputTokens;
  total.cacheReadTokens += res.cacheReadTokens ?? 0;
  total.cacheWriteTokens += res.cacheWriteTokens ?? 0;
  if (res.pricingKnown === undefined) return;
  total.costUsdMicros = BigInt(total.costUsdMicros ?? 0) + BigInt(res.costUsdMicros ?? 0);
  total.pricingKnown = (total.pricingKnown ?? true) && res.pricingKnown;
}

/** Call the gateway; a FailedPrecondition (no usable provider) is non-retryable. */
async function generateOrFail(deps: ActivityDeps, req: GenerateRequest): Promise<GenerateResult> {
  try {
    return await deps.model.generate(req);
  } catch (err) {
    if (err instanceof ConnectError && err.code === Code.FailedPrecondition) {
      throw ApplicationFailure.nonRetryable(err.rawMessage, MODEL_PROVIDER_NOT_CONNECTED);
    }
    throw err;
  }
}

async function loop(ctx: ToolContext, deps: ActivityDeps, input: RunAgentStepInput): Promise<Loop> {
  const messages = await startMessages(ctx, input);
  const total = emptyUsage();
  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const res = await generateOrFail(deps, buildGenerateRequest(input, messages));
    addUsage(total, res);
    const blocks = toModelBlocks(res.blocks, res.text);
    const uses = blocks.filter((b): b is ToolUseBlock => b.type === 'tool_use');
    if (res.stopReason !== 'tool_use' || uses.length === 0) {
      return { kind: 'final', result: { ...total, text: res.text } };
    }
    const waiting = await toolRound(ctx, messages, blocks, uses);
    if (waiting !== undefined) return waiting;
  }
  return { kind: 'final', result: { ...total, text: TOO_MANY_ROUNDS_TEXT } };
}

/**
 * Create the worker activities. The agent turn id equals the agent.reply event
 * id because the worker role cannot SELECT from event_log.event. Re-running a
 * task after a committed run returns the existing reply id (idempotent).
 * @param deps - model client, pool, Guard resolver and optional id generators.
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
      const ctx = toolContext(deps, input);
      return guarded(ctx, async () => {
        const out = await loop(ctx, deps, input);
        if (out.kind !== 'final') return out;
        const ids = { userTurnId: newId(), replyId: newId(), callId: ulid() };
        const replyEventId = await withUserContext(deps.pool, input.userId, (c) =>
          persist(c, input, out.result, ids),
        );
        return { kind: 'replied', replyEventId };
      });
    },
  };
}
