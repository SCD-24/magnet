import { MessageRole, TaskClass } from '@magnet/guard-proto';
import { withUserContext } from '@magnet/db';
import { MODEL_GATEWAY_CODE_DETAIL, WORKER_FAILURE_TYPES } from '@magnet/runtime-contracts';
import type {
  ModelBlock,
  ModelMessage,
  RunAgentStepInput,
  WorkerActivities,
} from '@magnet/runtime-contracts';
import { Code, ConnectError } from '@connectrpc/connect';
import { ApplicationFailure } from '@temporalio/activity';
import type pg from 'pg';
import type { ComputerClient } from '../computer/client.js';
import { loadStrongKeys } from '../brain/before-call.js';
import type { BrainClient } from '../brain/client.js';
import type { GuardClient } from '../guard/client.js';
import { createGateModeCache } from '../guard/gate-mode.js';
import { createStepBudget, type StepBudget } from './budget.js';
import { checkSpawnBudget } from './step-spawn-budget.js';
import type { CatalogueModel } from './budget.js';
import type { ResultStore, StepCheckpoint } from './checkpoint.js';
import {
  checkpointFor,
  checkpointRound,
  finish,
  loggedCall,
  modelTurn,
} from './step-checkpoint.js';
import type { RoundState, StepProgress } from './step-checkpoint.js';
import { priorResult, recordFailedUsage, startTaskAlive } from './step-events.js';
import { selfIdentityLine } from './prompt-context.js';
import { promptSizeOf, requestContext, taskMessages, type PromptSize } from './prompt-parts.js';
import type { RoutinesSnapshot } from './environment-block.js';
import { loadAgentRoutines, type RoutinesClient } from '../routines/executor.js';
import { roundProvenance, type Provenance } from './taint.js';
import { detachMessages, keepRecentImagesInBatches } from './detach-images.js';
import { toolContext } from './step-context.js';
import { toBlockInit, type BlockInit } from './block-init.js';
import { wrapUpReply } from './step-wrapup.js';
import { endRound, restoreWithReminders, toolRoundCap } from './round-budget.js';
import { suspensionOf, type Suspended } from './step-suspend.js';
import { resumePending, runToolUses } from './tools.js';
import type { ResponseBlock, ToolContext, ToolUseBlock } from './tools.js';
import { addStepUsage, emptyUsage, fromStepUsage, spentMicros, toStepUsage } from './usage.js';
import type { StepOutcome } from './usage.js';

/** Max tokens per call; 0 asks the model gateway for the model's own output cap. */
export const MAX_TOKENS = 0;
export { MAX_TOOL_ROUNDS } from './round-budget.js';
/** Newest screenshots left attached when older ones are detached (in batches; see below). */
export const KEEP_RECENT_SCREENSHOTS = 2;
/** Screenshots that may arrive before older ones are detached together, keeping the prefix cached. */
export const SCREENSHOT_DETACH_BATCH = 4;
/** Temporal failure type when the user has no usable model provider. */
export const MODEL_PROVIDER_NOT_CONNECTED = WORKER_FAILURE_TYPES.modelProviderNotConnected;
/** Temporal failure type of any other model gateway error (Connect code name in details). */
export const MODEL_GATEWAY_ERROR = WORKER_FAILURE_TYPES.modelGateway;
export type { BlockInit } from './block-init.js';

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
  /** Sends ALLOWed routines mutations to platform-api; absent when ROUTINES_API_URL is unset. */
  routinesClient?: RoutinesClient;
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
  /** After-error lookup (memory-engine); absent = no lookup. */
  brainClient?: BrainClient;
  /** Room posts one task may make (ROOM_POST_MAX_PER_TASK); absent = the default. */
  roomPostMaxPerTask?: number;
  /** Tool rounds per step (AGENT_MAX_TOOL_ROUNDS); absent = MAX_TOOL_ROUNDS. */
  maxToolRounds?: number;
  /** Clock (epoch ms) that times each model call for the call log; absent = Date.now. */
  now?: () => number;
}

function toChatMessage(m: ModelMessage): GenerateRequest['messages'][number] {
  const role = m.role === 'assistant' ? MessageRole.ASSISTANT : MessageRole.USER;
  const only = m.blocks.length === 1 ? m.blocks[0] : undefined;
  if (only?.type === 'text') return { role, text: only.text };
  return { role, text: '', blocks: m.blocks.map(toBlockInit) };
}

/**
 * Build the model request for a step. `context` holds only what stays the same for the agent
 * across tasks; the task's own context is in its user message (see prompt-parts.ts).
 * @param input - the step input.
 * @param messages - conversation so far; defaults to the resume state or the fresh context.
 * @param routines - this agent's routines read at step start; used only by a legacy resume.
 * @returns the gateway request.
 */
export function buildGenerateRequest(
  input: RunAgentStepInput,
  messages: ModelMessage[] = input.resume?.messages ?? taskMessages(input),
  routines?: RoutinesSnapshot,
): GenerateRequest {
  const context = requestContext(input, routines);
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

export type Loop = ({ kind: 'final'; result: StepOutcome & Sized } & Provenance) | Suspended;

async function startMessages(
  ctx: ToolContext,
  input: RunAgentStepInput,
  routines: RoutinesSnapshot | undefined,
): Promise<ModelMessage[]> {
  if (input.resume === undefined) return taskMessages(input, routines);
  const messages = [...input.resume.messages];
  ctx.round = messages.length;
  Object.assign(ctx, await roundProvenance(messages, ctx, input));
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
  budget: StepBudget,
): Promise<Suspended | undefined> {
  messages.push({ role: 'assistant', blocks });
  await checkSpawnBudget(ctx, uses, budget);
  await loadStrongKeys(ctx);
  const done = await runToolUses(ctx, uses, messages);
  if (done.results.length > 0) messages.push({ role: 'user', blocks: done.results });
  return suspensionOf(done, messages);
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
  checkpoint: StepProgress | undefined,
  routines: RoutinesSnapshot | undefined,
): Promise<RoundState> {
  const messages = await startMessages(ctx, input, routines);
  const startExecuted = ctx.executed === true;
  const saved = await restoreWithReminders(checkpoint, messages, toolRoundCap(deps));
  const total = fromStepUsage(input.resume?.usage);
  addStepUsage(total, saved?.usage);
  const progress =
    checkpoint === undefined
      ? {}
      : { progress: { checkpoint, carried: saved?.usage, startExecuted } };
  return {
    ...{ messages, total, own: emptyUsage(), unsaved: emptyUsage() },
    ...{ budget: createStepBudget(deps, input), firstRound: saved?.rounds.length ?? 0 },
    ...progress,
  };
}

async function loop(
  ctx: ToolContext,
  deps: ActivityDeps,
  input: RunAgentStepInput,
  checkpoint: StepProgress | undefined,
): Promise<Loop> {
  const { pool, logger } = deps;
  const { userId, agentId, tools } = input;
  const routines = await loadAgentRoutines({ pool, userId, agentId, tools, logger });
  const state = await startState(ctx, deps, input, checkpoint, routines);
  const stopKeepAlive = checkpoint?.keepAlive();
  const stopAlive = startTaskAlive(deps, input);
  try {
    return await rounds(ctx, deps, input, state, routines);
  } catch (err) {
    const terminal =
      ctx.executed === true || (err instanceof ApplicationFailure && err.nonRetryable);
    // A retry carries the checkpointed usage on; only the calls it does not cover are recorded.
    await recordFailedUsage(deps, input, terminal ? state.total : state.unsaved);
    if (terminal) await checkpoint?.discard();
    throw err;
  } finally {
    stopKeepAlive?.();
    stopAlive();
  }
}

/** The prompt size of the attempt's first model call (later calls leave it), and a cap-ended step. */
type Sized = { promptSize?: PromptSize; endedAtToolCap?: true };

/**
 * One budgeted gateway call: enforce the limits, call, settle the cost, fold it in (log: `round`).
 * The first call of the attempt records the size of each prompt part in `sized`.
 */
async function budgetedCall(
  deps: ActivityDeps,
  input: RunAgentStepInput,
  state: RoundState,
  round: number,
  sized: Sized,
  routines: RoutinesSnapshot | undefined,
): Promise<GenerateResult> {
  await state.budget.check(spentMicros(state.total));
  const keep = [KEEP_RECENT_SCREENSHOTS, SCREENSHOT_DETACH_BATCH] as const;
  const messages = keepRecentImagesInBatches(state.messages, ...keep);
  const request = buildGenerateRequest(input, messages, routines);
  sized.promptSize ??= promptSizeOf(request, input);
  const gateway = () => generateOrFail(deps, request);
  const { reply, failure } = await loggedCall(deps, state, round, gateway);
  if (failure !== undefined) throw failure;
  return reply;
}

/** The final loop result with the taint the replying round ran under and the prompt size. */
async function finalLoop(
  ctx: ToolContext,
  s: RoundState,
  input: RunAgentStepInput,
  text: string,
  sized: Sized,
) {
  const provenance = await roundProvenance(s.messages, ctx, input);
  return { kind: 'final' as const, result: { ...s.total, text, ...sized }, ...provenance };
}

/** A suspension as returned to the workflow: with the usage so far and image bytes left in this run. */
function suspendedLoop(waiting: Suspended, total: RoundState['total']): Loop {
  const messages = detachMessages(waiting.state.messages);
  return { ...waiting, state: { ...waiting.state, messages, usage: toStepUsage(total) } };
}

async function rounds(
  ctx: ToolContext,
  deps: ActivityDeps,
  input: RunAgentStepInput,
  state: RoundState,
  routines: RoutinesSnapshot | undefined,
): Promise<Loop> {
  const { messages, total } = state;
  const sized: Sized = {};
  const call = (s: RoundState, r: number) => budgetedCall(deps, input, s, r, sized, routines);
  for (let round = state.firstRound; round < toolRoundCap(deps); round++) {
    const turn = await modelTurn(state, round, () => call(state, round));
    if (turn.kind === 'final') return finalLoop(ctx, state, input, turn.text, sized);
    const before = messages.length;
    ctx.round = before;
    Object.assign(ctx, await roundProvenance(messages, ctx, input));
    const waiting = await toolRound(ctx, messages, turn.blocks, turn.uses, state.budget);
    if (waiting !== undefined) return suspendedLoop(waiting, total);
    await checkpointRound(ctx, deps, state, endRound(messages, before, round, toolRoundCap(deps)));
  }
  const text = await wrapUpReply(state, call, (e) =>
    deps.logger?.warn({ taskId: input.taskId, error: String(e) }, 'step.wrap_up_failed'),
  );
  return finalLoop(ctx, state, input, text, { ...sized, endedAtToolCap: true });
}

/**
 * Create the worker activities. The agent turn id equals the agent.reply event
 * id because the worker role may SELECT only step.model_call rows from
 * event_log.event (0045). Re-running a task after a committed run returns the
 * existing reply id, or the silent end its flagged step.model_call marks (idempotent).
 * @param deps - model client, pool, Guard resolver and optional id generators.
 * @returns the activity implementations.
 */
export function createActivities(deps: ActivityDeps): WorkerActivities {
  const gate = createGateModeCache(deps.logger);
  return {
    async runAgentStep(input) {
      const prior = await withUserContext(deps.pool, input.userId, (c) => priorResult(c, input));
      if (prior !== undefined) return prior;
      const ctx = toolContext(deps, input, gate);
      const checkpoint = checkpointFor(deps, input);
      return guarded(ctx, async () =>
        finish(deps, input, await loop(ctx, deps, input, checkpoint), checkpoint),
      );
    },
  };
}
