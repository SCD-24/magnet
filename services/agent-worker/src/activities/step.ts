import { MessageRole, TaskClass } from '@magnet/guard-proto';
import { withUserContext } from '@magnet/db';
import { MODEL_GATEWAY_CODE_DETAIL, WORKER_FAILURE_TYPES } from '@magnet/runtime-contracts';
import type {
  ModelBlock,
  ModelMessage,
  RunAgentStepInput,
  StepResult,
  WorkerActivities,
} from '@magnet/runtime-contracts';
import { Code, ConnectError } from '@connectrpc/connect';
import { ApplicationFailure } from '@temporalio/activity';
import type pg from 'pg';
import { ulid } from 'ulid';
import type { ComputerClient } from '../computer/client.js';
import type { GuardClient } from '../guard/client.js';
import { createStepBudget } from './budget.js';
import type { CatalogueModel } from './budget.js';
import type { ResultStore, StepCheckpoint } from './checkpoint.js';
import { checkpointFor, checkpointRound, finish, restore, roundRecord } from './step-checkpoint.js';
import type { RoundState } from './step-checkpoint.js';
import { findAgentTurn, recordFailedUsage } from './step-events.js';
import { promptContext, selfIdentityLine } from './prompt-context.js';
import { mergedTaint } from './taint.js';
import { guardNotConfigured } from './guard-availability.js';
import { finalText } from './final-reply.js';
import { resumePending, runToolUses, toModelBlocks } from './tools.js';
import type { ResponseBlock, ToolContext, ToolUseBlock } from './tools.js';
import {
  addStepUsage,
  addUsage,
  fromStepUsage,
  newUsageTotal,
  spentMicros,
  toStepUsage,
} from './usage.js';
import type { StepOutcome } from './usage.js';

/** Max tokens per call; 0 asks the model gateway for the model's own output cap. */
export const MAX_TOKENS = 0;
/** Max model calls per step. */
export const MAX_TOOL_ROUNDS = 8;
const TOO_MANY_ROUNDS_TEXT = 'I stopped after too many tool calls without reaching an answer.';
/** Temporal failure type when the user has no usable model provider. */
export const MODEL_PROVIDER_NOT_CONNECTED = WORKER_FAILURE_TYPES.modelProviderNotConnected;
/** Temporal failure type of any other model gateway error (Connect code name in details). */
export const MODEL_GATEWAY_ERROR = WORKER_FAILURE_TYPES.modelGateway;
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
  /** True when costUsdMicros is the worker's conservative estimate for a call the gateway could not price. */
  costEstimated?: boolean;
  /** provider:model of the class default that was unavailable before this reply's provider served it. */
  fallbackFrom?: string;
}

/** Dependencies of the worker activities. */
export interface ActivityDeps {
  model: {
    generate(req: GenerateRequest): Promise<GenerateResult>;
    /** The user's model catalogue with prices; used to estimate calls the gateway could not price. */
    listModels?(req: { userId: string }): Promise<{ models: CatalogueModel[] }>;
  };
  pool: pg.Pool;
  /** Receives `budget.unpriced` warnings; absent = silent. */
  logger?: { warn(obj: object, msg: string): void };
  newId?: () => string;
  newRequestId?: () => string;
  guardClientFor?: (agentId: string) => GuardClient;
  /** Carries out ALLOWed computer actions; absent when COMPUTER_URL is unset. */
  computerClient?: ComputerClient;
  /**
   * Checkpoint of the running step, keyed by the step. Absent = the heartbeat details of the
   * running activity (none outside an activity), so a retried attempt resumes after the last
   * completed round instead of calling the model again. Returning undefined turns it off.
   */
  checkpoint?: (key: string) => StepCheckpoint | undefined;
  /**
   * Where checkpointed tool results over the inline limit are kept (the shared-files object store,
   * reachable from every worker). Absent = such rounds are not checkpointed and a retry redoes them.
   */
  resultStore?: ResultStore;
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
  const context = promptContext(input.context);
  const identity = selfIdentityLine(input.context);
  return {
    userId: input.userId,
    agentId: input.agentId,
    taskId: input.taskId,
    taskClass: input.modelClass === 'triage' ? TaskClass.TRIAGE : TaskClass.COORDINATOR,
    system: identity === '' ? input.instructions : `${identity}\n\n${input.instructions}`,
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

type Suspended = Extract<
  StepResult,
  { kind: 'awaiting_approval' | 'awaiting_control' | 'agent_messages' }
>;
export type Loop = { kind: 'final'; result: StepOutcome; taint: string[] } | Suspended;

function toolContext(deps: ActivityDeps, input: RunAgentStepInput): ToolContext {
  return {
    taskId: input.taskId,
    userId: input.userId,
    agentId: input.agentId,
    definitionVersion: input.definitionVersion,
    tools: input.tools,
    guardFor: deps.guardClientFor ?? guardNotConfigured,
    ...(deps.computerClient === undefined ? {} : { computer: deps.computerClient }),
    newRequestId: deps.newRequestId ?? ulid,
    unattended: input.unattended === true,
    ...(deps.logger === undefined ? {} : { logger: deps.logger }),
  };
}

async function startMessages(ctx: ToolContext, input: RunAgentStepInput): Promise<ModelMessage[]> {
  if (input.resume === undefined) return initialMessages(input);
  const messages = [...input.resume.messages];
  ctx.round = messages.length;
  ctx.taint = mergedTaint(messages, ctx.tools, input.taint);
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
    // An action already ran; a retry would re-propose it under a new request id. Keep the
    // details so the workflow can still tell a model gateway failure apart.
    const message = err instanceof Error ? err.message : String(err);
    throw ApplicationFailure.create({
      message,
      type: 'ToolStepFailedAfterExecution',
      nonRetryable: true,
      ...(err instanceof ApplicationFailure && err.details ? { details: [...err.details] } : {}),
    });
  }
}

/**
 * Call the gateway. A FailedPrecondition (no usable provider) is non-retryable; any other
 * gateway error carries its Connect code name in the failure details, since Temporal would
 * otherwise keep only the message of a plain ConnectError. It stays retryable except
 * Unauthenticated (the provider rejected the credential), which a retry cannot fix.
 */
async function generateOrFail(deps: ActivityDeps, req: GenerateRequest): Promise<GenerateResult> {
  try {
    return await deps.model.generate(req);
  } catch (err) {
    if (!(err instanceof ConnectError)) throw err;
    if (err.code === Code.FailedPrecondition) {
      throw ApplicationFailure.nonRetryable(err.rawMessage, MODEL_PROVIDER_NOT_CONNECTED);
    }
    throw ApplicationFailure.create({
      message: err.message,
      type: MODEL_GATEWAY_ERROR,
      nonRetryable: err.code === Code.Unauthenticated,
      details: [{ [MODEL_GATEWAY_CODE_DETAIL]: Code[err.code] }],
      cause: err,
    });
  }
}

async function startState(
  ctx: ToolContext,
  deps: ActivityDeps,
  input: RunAgentStepInput,
  checkpoint: StepCheckpoint | undefined,
): Promise<RoundState> {
  const messages = await startMessages(ctx, input);
  const startExecuted = ctx.executed === true;
  const saved = await restore(checkpoint, messages);
  const total = fromStepUsage(input.resume?.usage);
  addStepUsage(total, saved?.usage);
  const progress =
    checkpoint === undefined
      ? {}
      : { progress: { checkpoint, carried: saved?.usage, startExecuted } };
  return {
    ...{ messages, total, own: newUsageTotal(), unsaved: newUsageTotal() },
    ...{ budget: createStepBudget(deps, input), firstRound: saved?.rounds.length ?? 0 },
    ...progress,
  };
}

async function loop(
  ctx: ToolContext,
  deps: ActivityDeps,
  input: RunAgentStepInput,
  checkpoint: StepCheckpoint | undefined,
): Promise<Loop> {
  const state = await startState(ctx, deps, input, checkpoint);
  const stopKeepAlive = checkpoint?.keepAlive();
  try {
    return await rounds(ctx, deps, input, state);
  } catch (err) {
    const terminal =
      ctx.executed === true || (err instanceof ApplicationFailure && err.nonRetryable);
    // A retry carries the checkpointed usage on; only the calls it does not cover are recorded.
    await recordFailedUsage(deps, input, terminal ? state.total : state.unsaved);
    if (terminal) await checkpoint?.discard();
    throw err;
  } finally {
    stopKeepAlive?.();
  }
}

/** One budgeted gateway call: enforce the limits, call, settle the cost and fold it into the usage. */
async function budgetedCall(
  deps: ActivityDeps,
  input: RunAgentStepInput,
  state: RoundState,
): Promise<GenerateResult> {
  const { messages, total, own, budget } = state;
  await budget.check(spentMicros(total));
  const raw = await generateOrFail(deps, buildGenerateRequest(input, messages));
  const { reply, failure } = await budget.settle(raw);
  addUsage(total, reply);
  addUsage(own, reply);
  addUsage(state.unsaved, reply);
  if (failure !== undefined) throw failure;
  return reply;
}

/** The final loop result with the taint the replying round ran under. */
function finalLoop(ctx: ToolContext, s: RoundState, input: RunAgentStepInput, text: string): Loop {
  const taint = mergedTaint(s.messages, ctx.tools, input.taint);
  return { kind: 'final', result: { ...s.total, text }, taint };
}

async function rounds(
  ctx: ToolContext,
  deps: ActivityDeps,
  input: RunAgentStepInput,
  state: RoundState,
): Promise<Loop> {
  const { messages, total } = state;
  for (let round = state.firstRound; round < MAX_TOOL_ROUNDS; round++) {
    const res = await budgetedCall(deps, input, state);
    const blocks = toModelBlocks(res.blocks, res.text);
    const uses = blocks.filter((b): b is ToolUseBlock => b.type === 'tool_use');
    if (res.stopReason !== 'tool_use' || uses.length === 0) {
      return finalLoop(ctx, state, input, finalText(res));
    }
    const before = messages.length;
    ctx.round = before;
    ctx.taint = mergedTaint(messages, ctx.tools, input.taint);
    const waiting = await toolRound(ctx, messages, blocks, uses);
    if (waiting !== undefined) {
      return { ...waiting, state: { ...waiting.state, usage: toStepUsage(total) } };
    }
    await checkpointRound(ctx, deps, state, roundRecord(round, messages.slice(before)));
  }
  return finalLoop(ctx, state, input, TOO_MANY_ROUNDS_TEXT);
}

/**
 * Create the worker activities. The agent turn id equals the agent.reply event
 * id because the worker role cannot SELECT from event_log.event. Re-running a
 * task after a committed run returns the existing reply id (idempotent).
 * @param deps - model client, pool, Guard resolver and optional id generators.
 * @returns the activity implementations.
 */
export function createActivities(deps: ActivityDeps): WorkerActivities {
  return {
    async runAgentStep(input) {
      const existing = await withUserContext(deps.pool, input.userId, (c) =>
        findAgentTurn(c, input.taskId),
      );
      if (existing !== undefined) return { kind: 'replied', replyEventId: existing };
      const ctx = toolContext(deps, input);
      const checkpoint = checkpointFor(deps, input);
      return guarded(ctx, async () =>
        finish(deps, input, await loop(ctx, deps, input, checkpoint), checkpoint),
      );
    },
  };
}
