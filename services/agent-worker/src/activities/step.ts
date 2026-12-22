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
import { isLegacyResume, promptSizeOf, taskMessages, type PromptSize } from './prompt-parts.js';
import type { RoutinesSnapshot } from './environment-block.js';
import { loadAgentRoutines, type RoutinesClient } from '../routines/executor.js';
import { roundProvenance, storedTaint, type Provenance } from './taint.js';
import { setStoredLabels } from './stored-labels.js';
import { keepRecentImagesInBatches } from './detach-images.js';
import { assistantMessage, type ReasoningBlock } from './reasoning.js';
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
import { attemptClock, continueIfOutOfTime, suspendedLoop, suspensionOf } from './step-suspend.js';
import { capStepRetry, failAttempt, retryingStatus, stepAttempt } from './step-retry.js';
import type { OutOfTime, Suspended } from './step-suspend.js';
import { resumePending, runToolUses } from './tools.js';
import { markIncomplete, markResumedLabels } from './labels-seen.js';
import type { ToolContext, ToolUseBlock } from './tools.js';
import { addStepUsage, emptyUsage, fromStepUsage, spentMicros } from './usage.js';
import type { StepOutcome } from './usage.js';

export { MAX_TOKENS, buildGenerateRequest } from './step-request.js';
export type { GenerateRequest, GenerateResult } from './step-request.js';
export const KEEP_RECENT_SCREENSHOTS = 2;
export const SCREENSHOT_DETACH_BATCH = 4;
export const MODEL_PROVIDER_NOT_CONNECTED = WORKER_FAILURE_TYPES.modelProviderNotConnected;
export const MODEL_GATEWAY_ERROR = WORKER_FAILURE_TYPES.modelGateway;
export type { BlockInit } from './block-init.js';

export interface ActivityDeps {
  model: {
    generate(req: GenerateRequest, options?: { signal?: AbortSignal }): Promise<GenerateResult>;
    listModels?(req: { userId: string }): Promise<{ models: CatalogueModel[] }>;
  };
  pool: pg.Pool;
  logger?: { warn(obj: object, msg: string): void };
  newId?: () => string;
  newRequestId?: () => string;
  guardClientFor?: (agentId: string) => GuardClient;
  computerClient?: ComputerClient;
  routinesClient?: RoutinesClient;
  checkpoint?: (key: string) => StepCheckpoint | undefined;
  resultStore?: ResultStore;
  brainClient?: BrainClient;
  retrievalClient?: RetrievalClient;
  nativeDevelopment?: boolean;
  roomPostMaxPerTask?: number;
  maxToolRounds?: number;
  defaultBudget?: DefaultBudget;
  now?: () => number;
  stepTimeLimitMs?: number;
  cancelSource?: () => CancelSource | undefined;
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
  markResumedLabels(ctx, input.resume);
  ctx.round = messages.length;
  Object.assign(ctx, await roundProvenance(messages, ctx, input));
  setStoredLabels(messages, ctx, input);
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

async function guarded<T>(ctx: ToolContext, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (ctx.executed !== true || err instanceof CancelledFailure) throw err;
    if (err instanceof StepAbandoned) throw err;
    if (err instanceof ApplicationFailure && err.nonRetryable) throw err;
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
  if ((saved?.rounds.length ?? 0) > 0) markIncomplete(ctx);
  const total = fromStepUsage(input.resume?.usage);
  addStepUsage(total, saved?.usage);
  const canThaw = stepAttempt(deps) !== 1;
  const progress =
    checkpoint === undefined
      ? {}
      : { progress: { checkpoint, carried: saved?.usage, startExecuted, canThaw } };
  return {
    ...{ messages, total, own: emptyUsage(), unsaved: emptyUsage(), ...held },
    ...{ budget: createStepBudget(deps, input), firstRound: saved?.rounds.length ?? 0 },
    ...progress,
  };
}

function routinesForStep(deps: ActivityDeps, input: RunAgentStepInput) {
  if (input.resume !== undefined && !isLegacyResume(input)) return Promise.resolve(undefined);
  const { pool, logger } = deps;
  const { userId, agentId, tools } = input;
  return loadAgentRoutines({ pool, userId, agentId, tools, logger });
}

async function loop(
  ctx: ToolContext,
  deps: ActivityDeps,
  input: RunAgentStepInput,
  { checkpoint, outOfTime }: { checkpoint: StepProgress | undefined; outOfTime: OutOfTime },
): Promise<Loop> {
  const routines = await routinesForStep(deps, input);
  const state = await startState(ctx, deps, input, checkpoint, routines);
  const stopKeepAlive = checkpoint?.keepAlive();
  const alive: AliveState = { retry: retryingStatus(stepAttempt(deps), checkpoint) };
  const stopAlive = startTaskAlive(deps, input, alive);
  const tracked = trackModelCalls(deps, alive);
  try {
    const run = () => rounds(ctx, tracked, input, state, { routines, outOfTime });
    return parkedLoop(ctx, state) ?? (await run());
  } catch (caught) {
    stopKeepAlive?.();
    throw await failAttempt(deps, { ctx, input, state, checkpoint, alive }, caught);
  } finally {
    stopKeepAlive?.();
    stopAlive();
  }
}

type Sized = { promptSize?: PromptSize; endedAtToolCap?: true };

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

async function finalLoop(
  ctx: ToolContext,
  s: RoundState,
  input: RunAgentStepInput,
  text: string,
  sized: Sized,
) {
  const provenance = await roundProvenance(s.messages, ctx, input);
  const taint = storedTaint(s.messages, ctx, input);
  return { kind: 'final' as const, result: { ...s.total, text, ...sized }, ...provenance, taint };
}

type Parked = { parked: PendingToolUse[] };

function parkedLoop(ctx: ToolContext, s: RoundState & Parked & ResumeSpawns): Loop | undefined {
  const spawning = spawnSuspension(s);
  if (spawning !== undefined) return suspendedLoop(ctx, spawning, s.total);
  const asking = questionResumeSuspension(s);
  if (asking !== undefined) return suspendedLoop(ctx, asking, s.total);
  if (s.parked.length === 0) return undefined;
  const state = { messages: s.messages, pending: s.parked };
  return suspendedLoop(ctx, { kind: 'awaiting_control', state }, s.total);
}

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
    const asked = await wrapUpAsked(deps, input);
    if (asked) return handover(ctx, [deps, input, state], call, { sized, reason: 'asked' });
    const turn = await modelTurn(state, round, () => call(state, round));
    if (turn.kind === 'final') return finalLoop(ctx, state, input, turn.text, sized);
    const before = messages.length;
    ctx.round = before;
    Object.assign(ctx, await roundProvenance(messages, ctx, input));
    setStoredLabels(messages, ctx, input);
    const waiting = await toolRound(ctx, messages, turn, state.budget, outOfTime);
    if (waiting !== undefined) return suspendedLoop(ctx, waiting, total);
    await checkpointRound(ctx, deps, state, endRound(messages, before, round, toolRoundCap(deps)));
  }
  return handover(ctx, [deps, input, state], call, { sized, reason: 'cap' });
}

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

export function createActivities(
  deps: ActivityDeps,
): WorkerActivities & Required<Pick<WorkerActivities, 'summariseThread'>> {
  const gate = createGateModeCache(deps.logger);
  return {
    async runAgentStep(input) {
      try {
        return await runStep(deps, gate, sideSafeInput(input));
      } catch (err) {
        throw capStepRetry(err, stepAttempt(deps));
      }
    },
    summariseThread: (input) => summariseThread(deps, input),
  };
}
