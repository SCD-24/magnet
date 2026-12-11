import { withUserContext } from '@magnet/db';
import { WORKER_FAILURE_TYPES } from '@magnet/runtime-contracts';
import type {
  ModelBlock,
  ModelMessage,
  PendingToolUse,
  RunAgentStepInput,
  StepResult,
  WorkerActivities,
} from '@magnet/runtime-contracts';
import { ApplicationFailure, CancelledFailure } from '@temporalio/activity';
import type pg from 'pg';
import type { ComputerClient } from '../computer/client.js';
import { loadStrongKeys } from '../brain/before-call.js';
import type { BrainClient } from '../brain/client.js';
import type { RetrievalClient } from '../memory/client.js';
import type { GuardClient } from '../guard/client.js';
import { createGateModeCache } from '../guard/gate-mode.js';
import { createStepBudget, type DefaultBudget, type StepBudget } from './budget.js';
import { checkSpawnBudget } from './step-spawn-budget.js';
import { buildGenerateRequest, type GenerateRequest, type GenerateResult } from './step-request.js';
import { sideSafeInput } from './side-tools.js';
import { assertToolLimit } from './tool-limit.js';
import { summariseThread } from './thread-summary.js';
import type { CatalogueModel } from './budget.js';
import type { ResultStore, StepCheckpoint } from './checkpoint.js';
import {
  checkpointFor,
  checkpointRound,
  finish,
  generateOrFail,
  loggedCall,
  modelTurn,
} from './step-checkpoint.js';
import type { RoundState, StepProgress } from './step-checkpoint.js';
import { priorResult, startTaskAlive, trackModelCalls, type AliveState } from './step-events.js';
import { promptSizeOf, taskMessages, type PromptSize } from './prompt-parts.js';
import type { RoutinesSnapshot } from './environment-block.js';
import { loadAgentRoutines, type RoutinesClient } from '../routines/executor.js';
import { roundProvenance, type Provenance } from './taint.js';
import { detachMessages, keepRecentImagesInBatches } from './detach-images.js';
import { assistantMessage, stripReasoning, type ReasoningBlock } from './reasoning.js';
import { HISTORY_MAX_CHARS, trimHistory } from './history-trim.js';
import { replayableReasoning } from './reasoning-replay.js';
import { cancelSourceOf, StepAbandoned, type CancelSource } from './cancellation.js';
import { toolContext } from './step-context.js';
import { wrapUpReply, type WrapUpReason } from './step-wrapup.js';
import { wrapUpAsked } from './wrap-up-request.js';
import { endRound, restoreWithReminders, toolRoundCap } from './round-budget.js';
import {
  questionResumeSuspension,
  resumeSpawns,
  spawnSuspension,
  type ResumeSpawns,
} from './step-resume.js';
import { attemptClock, continueIfOutOfTime, suspensionOf } from './step-suspend.js';
import { capStepRetry, failAttempt, retryingStatus, stepAttempt } from './step-retry.js';
import type { OutOfTime, Suspended } from './step-suspend.js';
import { resumePending, runToolUses } from './tools.js';
import type { ToolContext, ToolUseBlock } from './tools.js';
import { addStepUsage, emptyUsage, fromStepUsage, spentMicros, toStepUsage } from './usage.js';
import type { StepOutcome } from './usage.js';

export { MAX_TOKENS, buildGenerateRequest } from './step-request.js';
export type { GenerateRequest, GenerateResult } from './step-request.js';
/** Newest screenshots left attached when older ones are detached (in batches; see below). */
export const KEEP_RECENT_SCREENSHOTS = 2;
/** Screenshots that may arrive before older ones are detached together, keeping the prefix cached. */
export const SCREENSHOT_DETACH_BATCH = 4;
/** Temporal failure type when the user has no usable model provider. */
export const MODEL_PROVIDER_NOT_CONNECTED = WORKER_FAILURE_TYPES.modelProviderNotConnected;
/** Temporal failure type of any other model gateway error (Connect code name in details). */
export const MODEL_GATEWAY_ERROR = WORKER_FAILURE_TYPES.modelGateway;
export type { BlockInit } from './block-init.js';

/** Dependencies of the worker activities. */
export interface ActivityDeps {
  model: {
    /** Generate a reply; `signal` aborts the (streaming) call when the step is cancelled. */
    generate(req: GenerateRequest, options?: { signal?: AbortSignal }): Promise<GenerateResult>;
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
  /** The memory tool's search (memory-engine Retrieval); absent = search is unavailable. */
  retrievalClient?: RetrievalClient;
  /** NATIVE_DEVELOPMENT: on, the plan tool's `verify` and `checks` ask the runtime to run; absent = off. */
  nativeDevelopment?: boolean;
  /** Room posts one task may make (ROOM_POST_MAX_PER_TASK); absent = the default. */
  roomPostMaxPerTask?: number;
  /** Tool rounds per step (AGENT_MAX_TOOL_ROUNDS); 0 = no cap; absent (tests) = no cap too. */
  maxToolRounds?: number;
  /**
   * Fail-safe budget of an agent with no budget row (AGENT_DEFAULT_*_BUDGET_USD_MICROS, #809);
   * absent (tests) = none, such an agent is unlimited.
   */
  defaultBudget?: DefaultBudget;
  /** Clock (epoch ms) that times each model call for the call log and the step; absent = Date.now. */
  now?: () => number;
  /**
   * Wall time (ms) one step attempt may run. Absent = the running activity's start-to-close
   * timeout (none outside an activity: the step never ends early for time).
   */
  stepTimeLimitMs?: number;
  /**
   * Tells the running step that its workflow cancelled it, checked at safe points (before each
   * model call and each tool call). Absent = the running Temporal activity's (none outside one).
   */
  cancelSource?: () => CancelSource | undefined;
  /** The running step attempt, from 1. Absent = the running activity's (none outside one: no cap). */
  attempt?: () => number | undefined;
}

export type Loop = ({ kind: 'final'; result: StepOutcome & Sized } & Provenance) | Suspended;

async function startMessages(
  ctx: ToolContext,
  input: RunAgentStepInput,
  routines: RoutinesSnapshot | undefined,
  { parked, spawns, questions }: Parked & ResumeSpawns,
): Promise<ModelMessage[]> {
  if (input.resume === undefined) return taskMessages(input, routines);
  const messages = [...input.resume.messages];
  ctx.round = messages.length;
  Object.assign(ctx, await roundProvenance(messages, ctx, input));
  const { pending, controlWait, completed = [] } = input.resume;
  const settled = await resumePending(ctx, pending, controlWait, parked, spawns, questions);
  const results = [...settled, ...completed];
  const last = messages[messages.length - 1];
  if (results.length === 0) return messages;
  if (last?.role === 'user') {
    messages[messages.length - 1] = { ...last, blocks: [...last.blocks, ...results] };
  } else {
    messages.push({ role: 'user', blocks: results });
  }
  return messages;
}

/** Run a round's tool uses; it ends in a suspension, or in 'continue' once the attempt is out of time. */
async function toolRound(
  ctx: ToolContext,
  messages: ModelMessage[],
  {
    blocks,
    uses,
    reasoning,
  }: { blocks: ModelBlock[]; uses: ToolUseBlock[]; reasoning: ReasoningBlock[] },
  budget: StepBudget,
  outOfTime: OutOfTime,
): Promise<Suspended | undefined> {
  messages.push(assistantMessage(blocks, reasoning));
  await checkSpawnBudget(ctx, uses, budget);
  await loadStrongKeys(ctx);
  const done = await runToolUses(ctx, uses, messages);
  if (done.results.length > 0) messages.push({ role: 'user', blocks: done.results });
  return suspensionOf(done, messages) ?? continueIfOutOfTime(outOfTime, messages);
}

/** Once an action ran, failures become non-retryable so no retry re-proposes it. */
async function guarded<T>(ctx: ToolContext, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (ctx.executed !== true || err instanceof CancelledFailure) throw err;
    if (err instanceof StepAbandoned) throw err;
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

async function startState(
  ctx: ToolContext,
  deps: ActivityDeps,
  input: RunAgentStepInput,
  checkpoint: StepProgress | undefined,
  routines: RoutinesSnapshot | undefined,
): Promise<RoundState & Parked & ResumeSpawns> {
  const held = { parked: [] as PendingToolUse[], ...resumeSpawns() };
  const messages = await startMessages(ctx, input, routines, held);
  const startExecuted = ctx.executed === true;
  const saved = await restoreWithReminders(checkpoint, messages, toolRoundCap(deps));
  const total = fromStepUsage(input.resume?.usage);
  addStepUsage(total, saved?.usage);
  const progress =
    checkpoint === undefined
      ? {}
      : { progress: { checkpoint, carried: saved?.usage, startExecuted } };
  return {
    ...{ messages, total, own: emptyUsage(), unsaved: emptyUsage(), ...held },
    ...{ budget: createStepBudget(deps, input), firstRound: saved?.rounds.length ?? 0 },
    ...progress,
  };
}

/** Run the step's rounds. An attempt Temporal abandoned (StepAbandoned) records only its unsaved spend and keeps its checkpoint. */
async function loop(
  ctx: ToolContext,
  deps: ActivityDeps,
  input: RunAgentStepInput,
  { checkpoint, outOfTime }: { checkpoint: StepProgress | undefined; outOfTime: OutOfTime },
): Promise<Loop> {
  const { pool, logger } = deps;
  const { userId, agentId, tools } = input;
  const routines = await loadAgentRoutines({ pool, userId, agentId, tools, logger });
  const state = await startState(ctx, deps, input, checkpoint, routines);
  const stopKeepAlive = checkpoint?.keepAlive();
  const alive: AliveState = { retry: retryingStatus(stepAttempt(deps), checkpoint) };
  const stopAlive = startTaskAlive(deps, input, alive);
  const tracked = trackModelCalls(deps, alive);
  try {
    return parkedLoop(state) ?? (await rounds(ctx, tracked, input, state, { routines, outOfTime }));
  } catch (caught) {
    // Stopped first, so no keep-alive heartbeat overwrites the retry note failAttempt writes.
    stopKeepAlive?.();
    throw await failAttempt(deps, { ctx, input, state, checkpoint, alive }, caught);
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
  const view = trimHistory(keepRecentImagesInBatches(state.messages, ...keep), HISTORY_MAX_CHARS);
  // Trimming and detaching edit earlier messages; reasoning bound to them must not go back.
  const messages = replayableReasoning(view, state.sent ?? []);
  state.sent = messages;
  const cap = toolRoundCap(deps);
  const request = buildGenerateRequest(input, messages, routines, cap);
  sized.promptSize ??= promptSizeOf(request, input, cap);
  const gateway = (signal?: AbortSignal) => generateOrFail(deps, request, signal);
  const { reply, failure } = await loggedCall(deps, state, round, gateway, request);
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

/**
 * A suspension as returned to the workflow: with the usage so far, and image bytes and reasoning
 * left in this run (reasoning is carried only within one step run, never in workflow state).
 */
function suspendedLoop(waiting: Suspended, total: RoundState['total']): Loop {
  const messages = stripReasoning(detachMessages(waiting.state.messages));
  return { ...waiting, state: { ...waiting.state, messages, usage: toStepUsage(total) } };
}

/** Approved calls a resume parked for control; the step suspends on them before any round. */
type Parked = { parked: PendingToolUse[] };

/**
 * The suspension of a resume before any round: 'delegations' when an approved call settled into a
 * spawn, else awaiting_control when approved calls parked; undefined if neither did.
 */
function parkedLoop(s: RoundState & Parked & ResumeSpawns): Loop | undefined {
  const spawning = spawnSuspension(s);
  if (spawning !== undefined) return suspendedLoop(spawning, s.total);
  const asking = questionResumeSuspension(s);
  if (asking !== undefined) return suspendedLoop(asking, s.total);
  if (s.parked.length === 0) return undefined;
  const state = { messages: s.messages, pending: s.parked };
  return suspendedLoop({ kind: 'awaiting_control', state }, s.total);
}

/** End the step with a handover: one extra model call asked to answer now; only a cap sets `endedAtToolCap`. */
async function handover(
  ctx: ToolContext,
  [deps, input, state]: [ActivityDeps, RunAgentStepInput, RoundState],
  call: (s: RoundState, r: number) => Promise<GenerateResult>,
  how: { sized: Sized; reason: WrapUpReason },
): Promise<Loop> {
  const warn = (e: unknown) =>
    deps.logger?.warn({ taskId: input.taskId, error: String(e) }, 'step.wrap_up_failed');
  const text = await wrapUpReply(state, call, warn, how.reason);
  const sized = how.reason === 'cap' ? { ...how.sized, endedAtToolCap: true as const } : how.sized;
  return finalLoop(ctx, state, input, text, sized);
}

async function rounds(
  ctx: ToolContext,
  deps: ActivityDeps,
  input: RunAgentStepInput,
  state: RoundState,
  { routines, outOfTime }: { routines: RoutinesSnapshot | undefined; outOfTime: OutOfTime },
): Promise<Loop> {
  const { messages, total } = state;
  const sized: Sized = {};
  const call = (s: RoundState, r: number) => budgetedCall(deps, input, s, r, sized, routines);
  for (let round = state.firstRound; round < toolRoundCap(deps); round++) {
    // The coordinator asked for a wrap-up (#884): hand over now, not another round.
    const asked = await wrapUpAsked(deps, input);
    if (asked) return handover(ctx, [deps, input, state], call, { sized, reason: 'asked' });
    const turn = await modelTurn(state, round, () => call(state, round));
    if (turn.kind === 'final') return finalLoop(ctx, state, input, turn.text, sized);
    const before = messages.length;
    ctx.round = before;
    Object.assign(ctx, await roundProvenance(messages, ctx, input));
    const waiting = await toolRound(ctx, messages, turn, state.budget, outOfTime);
    if (waiting !== undefined) return suspendedLoop(waiting, total);
    await checkpointRound(ctx, deps, state, endRound(messages, before, round, toolRoundCap(deps)));
  }
  return handover(ctx, [deps, input, state], call, { sized, reason: 'cap' });
}

/** One step attempt: the committed result of an earlier run, else the step's rounds. */
async function runStep(
  deps: ActivityDeps,
  gate: ReturnType<typeof createGateModeCache>,
  input: RunAgentStepInput,
): Promise<StepResult> {
  const outOfTime = attemptClock(deps);
  const prior = await withUserContext(deps.pool, input.userId, (c) => priorResult(c, input));
  if (prior !== undefined) return prior;
  assertToolLimit(input);
  const ctx = { ...toolContext(deps, input, gate), cancel: cancelSourceOf(deps) };
  const checkpoint = checkpointFor(deps, input);
  return guarded(ctx, async () =>
    finish(deps, input, await loop(ctx, deps, input, { checkpoint, outOfTime }), checkpoint),
  );
}

/**
 * Create the worker activities. The agent turn id equals the agent.reply event
 * id because the worker role may SELECT only step.model_call rows from
 * event_log.event (0045). Re-running a task after a committed run returns the
 * existing reply id, or the silent end its flagged step.model_call marks (idempotent).
 * @param deps - model client, pool, Guard resolver and optional id generators.
 * @returns the activity implementations.
 */
export function createActivities(
  deps: ActivityDeps,
): WorkerActivities & Required<Pick<WorkerActivities, 'summariseThread'>> {
  const gate = createGateModeCache(deps.logger);
  return {
    async runAgentStep(input) {
      try {
        return await runStep(deps, gate, sideSafeInput(input));
      } catch (err) {
        // Failures outside the rounds (e.g. the prior-result read) get the same retry cap.
        throw capStepRetry(err, stepAttempt(deps));
      }
    },
    summariseThread: (input) => summariseThread(deps, input),
  };
}
