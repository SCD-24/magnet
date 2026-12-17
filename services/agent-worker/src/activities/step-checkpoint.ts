import type { ModelMessage, RunAgentStepInput, StepResult } from '@magnet/runtime-contracts';
import { monotonicFactory, ulid } from 'ulid';
import type { ModelBlock, StepCallLogEntry, StepUsage } from '@magnet/runtime-contracts';
import { stepUsageSchema, WORKER_FAILURE_TYPES } from '@magnet/runtime-contracts';
import { Code, ConnectError } from '@connectrpc/connect';
import { ApplicationFailure } from '@temporalio/activity';
import { z } from 'zod';
import { cancellableCall, cancelSourceOf, finalWriter, stopIfCancelled } from './cancellation.js';
import { appendCall, callEntryOf } from './call-log.js';
import { noteLayers } from './prefix-layers.js';
import { heartbeatCheckpoint, inActivity, unavailableResultStore } from './checkpoint.js';
import type {
  CheckpointRound,
  CheckpointState,
  ResultStore,
  StepCheckpoint,
} from './checkpoint.js';
import type { CostedReply, StepBudget } from './budget.js';
import { isSilentReply, persist, persistSilent, recordFailedUsage } from './step-events.js';
import type { ActivityDeps, GenerateRequest, GenerateResult, Loop } from './step.js';
import { finalText } from './final-reply.js';
import { gatewayFailure } from './gateway-failure.js';
import { assistantMessage, dropForeignReasoning, reasoningOf } from './reasoning.js';
import type { ReasoningBlock } from './reasoning.js';
import { toModelBlocks } from './tools.js';
import type { ToolContext, ToolResultBlock, ToolUseBlock } from './tools.js';
import { addStepUsage, addUsage, emptyUsage, fromStepUsage, toStepUsage } from './usage.js';
import type { UsageTotal } from './usage.js';

/** The model output of a round, frozen before its tools run so a retry proposes the same tool uses. */
export interface RoundIntent {
  /** Zero-based index of the round within the step. */
  roundIndex: number;
  /** Length of the conversation the round's model call answered (the tool context's round). */
  round: number;
  /** The assistant message (text and tool_use blocks) of the round. */
  assistant: ModelBlock[];
  /** Usage of the model call behind the round, paid by the attempt that froze it. */
  usage: StepUsage;
}

/** A step checkpoint that also freezes each round's model output in the result store. */
export interface StepProgress extends StepCheckpoint {
  /** Durably freeze a round's output; false when the result store keeps nothing (nothing frozen). */
  saveIntent(intent: RoundIntent): Promise<boolean>;
  /** The frozen output of round `roundIndex`, or undefined when none is readable. */
  loadIntent(roundIndex: number): Promise<RoundIntent | undefined>;
}

/** What a round's model call asked for: the final reply, or tool uses to run. */
export type Turn =
  | { kind: 'final'; text: string }
  | { kind: 'tools'; blocks: ModelBlock[]; uses: ToolUseBlock[]; reasoning: ReasoningBlock[] };

const storedIntentSchema = z.object({
  roundIndex: z.number().int().nonnegative(),
  round: z.number().int().nonnegative(),
  assistant: z.array(z.object({ type: z.string() }).passthrough()),
  usage: stepUsageSchema,
});

/** Checkpointing of a step attempt: where it saves, and what earlier attempts already paid. */
export interface Progress {
  checkpoint: StepProgress;
  /** Usage of the calls behind the checkpointed rounds, made by earlier attempts. */
  carried: StepUsage | undefined;
  /** Whether an action already ran before the first round (a resumed tool use no checkpoint covers). */
  startExecuted: boolean;
}

export interface RoundState {
  messages: ModelMessage[];
  /**
   * Usage of the whole step: carried from suspended attempts and from the checkpoint, plus this
   * attempt's calls.
   */
  total: UsageTotal;
  /** Usage of this attempt's own calls only. */
  own: UsageTotal;
  /** Usage of this attempt's calls that no saved checkpoint carries on to a retry. */
  unsaved: UsageTotal;
  budget: StepBudget;
  /** Index of the first round this attempt runs; the rounds before it come from the checkpoint. */
  firstRound: number;
  progress?: Progress;
  /** Call-log entry of the latest call this attempt folded in; a frozen intent carries it on. */
  lastCall?: StepCallLogEntry;
  /** The messages the attempt's latest model call sent (see replayableReasoning). */
  sent?: ModelMessage[];
}

/**
 * Call the gateway. A FailedPrecondition (no usable provider) is non-retryable; any other
 * gateway error carries its Connect code name in the failure details, since Temporal would
 * otherwise keep only the message of a plain ConnectError. It stays retryable except
 * Unauthenticated (the provider rejected the credential) and InvalidArgument (the provider
 * refused the request itself, e.g. a prompt past its context window), which a retry cannot fix.
 * @param deps - holds the model gateway client.
 * @param req - the gateway request.
 * @param signal - aborts the call when the step is cancelled.
 * @returns the gateway reply.
 */
export async function generateOrFail(
  deps: ActivityDeps,
  req: GenerateRequest,
  signal?: AbortSignal,
): Promise<GenerateResult> {
  try {
    return await deps.model.generate(req, signal === undefined ? undefined : { signal });
  } catch (err) {
    if (!(err instanceof ConnectError)) throw err;
    if (err.code === Code.FailedPrecondition) {
      throw ApplicationFailure.nonRetryable(
        err.rawMessage,
        WORKER_FAILURE_TYPES.modelProviderNotConnected,
      );
    }
    throw gatewayFailure(err);
  }
}

/**
 * Make one gateway call timed by the step's clock (`deps.now`, else Date.now), settle its cost and
 * fold it into `total`, `own` and `unsaved`, with one call-log entry under `round`. The clock is
 * read just around `gateway`, so the entry's `at` and `durationMs` cover the model call only. A
 * settle failure is returned with the reply, after the call is folded in. The call sits between
 * two cancellation safe points: a cancelled step makes no call, a call aborted by the cancel ends
 * as the cancellation, and a reply that arrives after the cancel is counted, then discarded.
 * With `request`, the entry carries its prefix-layer hashes (see noteLayers).
 */
export async function loggedCall(
  deps: ActivityDeps,
  state: RoundState,
  round: number,
  gateway: (signal?: AbortSignal) => Promise<GenerateResult>,
  request?: GenerateRequest,
): Promise<CostedReply> {
  const cancel = cancelSourceOf(deps);
  const clock = deps.now ?? Date.now;
  const at = clock();
  const raw = await cancellableCall(cancel, gateway);
  // A wall clock can step back; a negative duration would not pass the log's schema.
  const durationMs = Math.max(0, clock() - at);
  const settled = await state.budget.settle(raw);
  const entry = callEntryOf(settled.reply, round, at, durationMs);
  if (request !== undefined) noteLayers(entry, request, state.lastCall);
  for (const usage of [state.total, state.own, state.unsaved]) {
    addUsage(usage, settled.reply);
    appendCall(usage, entry);
  }
  state.lastCall = entry;
  stopIfCancelled(cancel);
  return settled;
}

/** Rebuild the conversation of the checkpointed rounds on top of the starting messages. */
export async function restore(
  checkpoint: StepCheckpoint | undefined,
  messages: ModelMessage[],
): Promise<CheckpointState | undefined> {
  const saved = await checkpoint?.load();
  for (const r of saved?.rounds ?? []) {
    messages.push(assistantMessage(r.assistant));
    if (r.results.length > 0) messages.push({ role: 'user', blocks: r.results });
  }
  return saved;
}

/** The record of a round that just ran: the messages it appended (assistant, then tool results). */
export function roundRecord(roundIndex: number, added: ModelMessage[]): CheckpointRound {
  const results = (added[1]?.blocks ?? []).filter(
    (b): b is ToolResultBlock => b.type === 'tool_result',
  );
  return { roundIndex, assistant: added[0]?.blocks ?? [], results };
}

/**
 * Save a completed round so a retried attempt continues after it. The saved usage is what the
 * earlier attempts and this one paid so far; it is recorded once, by whichever attempt ends the
 * step. A save that fails only costs the shortcut: the round is redone on a retry.
 */
export async function checkpointRound(
  ctx: ToolContext,
  deps: ActivityDeps,
  state: RoundState,
  round: CheckpointRound,
): Promise<void> {
  const { progress, own } = state;
  if (progress === undefined) return;
  const sofar = fromStepUsage(progress.carried);
  addStepUsage(sofar, toStepUsage(own));
  try {
    await progress.checkpoint.save(round, toStepUsage(sofar));
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    deps.logger?.warn({ taskId: ctx.taskId, error }, 'step.checkpoint_failed');
    return;
  }
  state.unsaved = emptyUsage();
  // Actions of the saved rounds are in the checkpoint, so no retry proposes them again.
  ctx.executed = progress.startExecuted;
}

/** The tool uses among a round's assistant blocks. */
function toolUses(blocks: ModelBlock[]): ToolUseBlock[] {
  return blocks.filter((b): b is ToolUseBlock => b.type === 'tool_use');
}

function parseIntent(text: string | undefined, roundIndex: number): RoundIntent | undefined {
  if (text === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  const parsed = storedIntentSchema.safeParse(value);
  if (!parsed.success || parsed.data.roundIndex !== roundIndex) return undefined;
  return { ...parsed.data, assistant: parsed.data.assistant as unknown as ModelBlock[] };
}

/** Result-store key of a round's intent: deterministic, so a retry finds it with nothing else. */
function intentKeyOf(stepKey: string, roundIndex: number): string {
  return `${stepKey}/intent/${String(roundIndex)}`;
}

/** Remove what is stored under `keys`; one that is missing or fails to go is left alone. */
async function removeAll(store: ResultStore, keys: string[]): Promise<void> {
  const refs = keys.flatMap((k) => store.refOf(k) ?? []);
  await Promise.all(refs.map((ref) => store.remove(ref).catch(() => undefined)));
}

/**
 * Add round intents to a checkpoint. Each is put in the result store under the deterministic key
 * `<step key>/intent/<roundIndex>` and found again through `refOf` of that key, since a retry has no
 * reference to go by (the heartbeat details may be lost). Discard removes them with the checkpoint:
 * every intent of the step has an index up to the highest one touched, so discard finds them all.
 */
export function withIntents(base: StepCheckpoint, store: ResultStore, key: string): StepProgress {
  let highest = -1;
  return {
    ...base,
    async saveIntent(intent) {
      // Known gap: without a shared-files store nothing is frozen; a retry calls the model again.
      if (store.refOf(intentKeyOf(key, intent.roundIndex)) === undefined) return false;
      highest = Math.max(highest, intent.roundIndex);
      await store.put(intentKeyOf(key, intent.roundIndex), JSON.stringify(intent));
      return true;
    },
    async loadIntent(roundIndex) {
      highest = Math.max(highest, roundIndex);
      const ref = store.refOf(intentKeyOf(key, roundIndex));
      return ref === undefined ? undefined : parseIntent(await store.get(ref), roundIndex);
    },
    async discard() {
      const keys = Array.from({ length: highest + 1 }, (_, i) => intentKeyOf(key, i));
      highest = -1;
      await Promise.all([base.discard(), removeAll(store, keys)]);
    },
  };
}

/**
 * Freeze a round's model output before its tools run, and wait until it is durable: a retry then
 * proposes the same tool uses instead of calling the model again. A failed save fails the attempt
 * before any tool runs. Once frozen, the call is carried by the intent, so `unsaved` (restored to
 * `unsavedBefore`, its value before the call) no longer counts it.
 */
async function freezeIntent(
  state: RoundState,
  intent: Omit<RoundIntent, 'usage'>,
  reply: GenerateResult,
  unsavedBefore: StepUsage,
): Promise<void> {
  if (state.progress === undefined) return;
  const usage = emptyUsage();
  addUsage(usage, reply);
  if (state.lastCall !== undefined) appendCall(usage, state.lastCall);
  const frozen = await state.progress.checkpoint.saveIntent({
    ...intent,
    usage: toStepUsage(usage),
  });
  if (frozen) state.unsaved = fromStepUsage(unsavedBefore);
}

/**
 * The round's output frozen by an earlier attempt, if any. The dead attempt paid its call, so its
 * usage is carried on like the checkpointed rounds' (counted once, by the attempt that ends the step).
 */
async function thawIntent(state: RoundState, roundIndex: number): Promise<Turn | undefined> {
  const { progress } = state;
  const intent = await progress?.checkpoint.loadIntent(roundIndex);
  // An intent that answered another conversation than this one would replay the wrong tool uses.
  if (progress === undefined || intent?.round !== state.messages.length) return undefined;
  const carried = fromStepUsage(progress.carried);
  addStepUsage(carried, intent.usage);
  progress.carried = toStepUsage(carried);
  addStepUsage(state.total, intent.usage);
  // Its reasoning is not frozen: the restored conversation it would follow reads back changed.
  const { assistant } = intent;
  return { kind: 'tools', blocks: assistant, uses: toolUses(assistant), reasoning: [] };
}

/**
 * The round's model output: frozen by an earlier attempt, else the budgeted `call`, frozen before
 * any of its tool uses runs.
 */
export async function modelTurn(
  state: RoundState,
  roundIndex: number,
  call: () => Promise<GenerateResult>,
): Promise<Turn> {
  const thawed = await thawIntent(state, roundIndex);
  if (thawed !== undefined) return thawed;
  const unsavedBefore = toStepUsage(state.unsaved);
  const res = await call();
  // Reasoning another provider made is unreadable to the one serving the step now.
  dropForeignReasoning(state.messages, res.provider);
  const blocks = toModelBlocks(res.blocks, res.text);
  const uses = toolUses(blocks);
  if (res.stopReason !== 'tool_use' || uses.length === 0) {
    return { kind: 'final', text: finalText(res) };
  }
  const reasoning = reasoningOf(res.blocks);
  const intent = { roundIndex, round: state.messages.length, assistant: blocks };
  await freezeIntent(state, intent, res, unsavedBefore);
  return { kind: 'tools', blocks, uses, reasoning };
}

/** The running activity's heartbeat checkpoint, unless one is injected (none outside an activity). */
function heartbeatOf(
  deps: ActivityDeps,
  key: string,
  store: ResultStore,
): StepCheckpoint | undefined {
  if (deps.checkpoint !== undefined || !inActivity()) return undefined;
  return heartbeatCheckpoint(key, store);
}

/** The checkpoint of this step: the injected one, else the running activity's heartbeat details. */
export function checkpointFor(
  deps: ActivityDeps,
  input: RunAgentStepInput,
): StepProgress | undefined {
  const key = `${input.taskId}:${String(input.resume?.messages.length ?? 0)}`;
  const store = deps.resultStore ?? unavailableResultStore();
  const checkpoint = deps.checkpoint?.(key) ?? heartbeatOf(deps, key, store);
  return checkpoint === undefined ? undefined : withIntents(checkpoint, store, key);
}

/**
 * Shared by the turn ids of every step: within one millisecond a plain `ulid()` does not order its
 * ids, so the reply could sort before the user turn it answers.
 */
const newTurnId = monotonicFactory();

/**
 * Persist a step's final reply. A room turn's no-reply sentinel posts nothing: only the user turn
 * and the step's spend are written, and the step ends silent. A step cancelled before the write
 * drops its reply, records its spend, drops the checkpoint and ends as the cancellation.
 */
async function persistFinal(
  deps: ActivityDeps,
  input: RunAgentStepInput,
  out: Extract<Loop, { kind: 'final' }>,
  checkpoint: StepCheckpoint | undefined,
): Promise<StepResult> {
  const newId = deps.newId ?? newTurnId;
  // In this order, so the delivered copy of a routine run sorts after the reply it copies.
  const ids = { userTurnId: newId(), replyId: newId(), deliveryId: newId(), callId: ulid() };
  const dropped = async () => {
    // The result spreads the step's total; its type leaves the call-log fields out.
    await recordFailedUsage(deps, input, { ...emptyUsage(), ...out.result });
    await checkpoint?.discard();
  };
  const write = finalWriter(deps, input, dropped);
  if (isSilentReply(input, out.result.text)) {
    const replied = await write((c) => persistSilent(c, input, out.result, ids, out.taintComplete));
    return replied === undefined ? { kind: 'silent' } : { kind: 'replied', replyEventId: replied };
  }
  const replyEventId = await write((c) => persist(c, input, out.result, ids, out));
  return { kind: 'replied', replyEventId };
}

/** Persist the final reply of a step (a suspension is returned as it is) and drop its checkpoint. */
export async function finish(
  deps: ActivityDeps,
  input: RunAgentStepInput,
  out: Loop,
  checkpoint: StepCheckpoint | undefined,
): Promise<StepResult> {
  const result =
    out.kind === 'final' ? await persistFinal(deps, input, out, checkpoint) : (out as StepResult);
  await checkpoint?.discard();
  return result;
}
