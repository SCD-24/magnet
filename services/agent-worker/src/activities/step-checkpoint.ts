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
import {
  isRoomTurn,
  isSilentReply,
  persist,
  persistSilent,
  recordFailedUsage,
} from './step-events.js';
import type { ActivityDeps, GenerateRequest, GenerateResult, Loop } from './step.js';
import { finalText } from './final-reply.js';
import { gatewayFailure } from './gateway-failure.js';
import { assistantMessage, dropForeignReasoning, reasoningOf } from './reasoning.js';
import type { ReasoningBlock } from './reasoning.js';
import { toModelBlocks } from './tools.js';
import type { ToolContext, ToolResultBlock, ToolUseBlock } from './tools.js';
import { addStepUsage, addUsage, emptyUsage, fromStepUsage, toStepUsage } from './usage.js';
import type { UsageTotal } from './usage.js';

export interface RoundIntent {
  roundIndex: number;
  round: number;
  assistant: ModelBlock[];
  usage: StepUsage;
}

export interface StepProgress extends StepCheckpoint {
  saveIntent(intent: RoundIntent): Promise<boolean>;
  loadIntent(roundIndex: number): Promise<RoundIntent | undefined>;
}

export type Turn =
  | { kind: 'final'; text: string }
  | { kind: 'tools'; blocks: ModelBlock[]; uses: ToolUseBlock[]; reasoning: ReasoningBlock[] };

const storedIntentSchema = z.object({
  roundIndex: z.number().int().nonnegative(),
  round: z.number().int().nonnegative(),
  assistant: z.array(z.object({ type: z.string() }).passthrough()),
  usage: stepUsageSchema,
});

export interface Progress {
  checkpoint: StepProgress;
  carried: StepUsage | undefined;
  startExecuted: boolean;
  canThaw?: boolean;
}

export interface RoundState {
  messages: ModelMessage[];
  total: UsageTotal;
  own: UsageTotal;
  unsaved: UsageTotal;
  budget: StepBudget;
  firstRound: number;
  progress?: Progress;
  lastCall?: StepCallLogEntry;
  sent?: ModelMessage[];
}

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

export function roundRecord(roundIndex: number, added: ModelMessage[]): CheckpointRound {
  const results = (added[1]?.blocks ?? []).filter(
    (b): b is ToolResultBlock => b.type === 'tool_result',
  );
  return { roundIndex, assistant: added[0]?.blocks ?? [], results };
}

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
  ctx.executed = progress.startExecuted;
}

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

function intentKeyOf(stepKey: string, roundIndex: number): string {
  return `${stepKey}/intent/${String(roundIndex)}`;
}

async function removeAll(store: ResultStore, keys: string[]): Promise<void> {
  const refs = keys.flatMap((k) => store.refOf(k) ?? []);
  await Promise.all(refs.map((ref) => store.remove(ref).catch(() => undefined)));
}

async function writeIntent(
  store: ResultStore,
  key: string,
  intent: RoundIntent,
  mark: (n: number) => void,
): Promise<boolean> {
  const k = intentKeyOf(key, intent.roundIndex);
  if (store.refOf(k) === undefined) return false;
  mark(intent.roundIndex);
  await store.put(k, JSON.stringify(intent));
  return true;
}

async function readIntent(
  store: ResultStore,
  key: string,
  roundIndex: number,
  mark: (n: number) => void,
): Promise<RoundIntent | undefined> {
  const ref = store.refOf(intentKeyOf(key, roundIndex));
  const raw = ref === undefined ? undefined : await store.get(ref);
  if (raw === undefined) return undefined;
  mark(roundIndex);
  return parseIntent(raw, roundIndex);
}

export function withIntents(base: StepCheckpoint, store: ResultStore, key: string): StepProgress {
  let highest = -1;
  const mark = (n: number) => {
    highest = Math.max(highest, n);
  };
  return {
    ...base,
    async load() {
      const saved = await base.load();
      if (saved !== undefined && saved.rounds.length > 0) mark(saved.rounds.length);
      return saved;
    },
    saveIntent: (intent) => writeIntent(store, key, intent, mark),
    loadIntent: (roundIndex) => readIntent(store, key, roundIndex, mark),
    async discard() {
      const keys = Array.from({ length: highest + 1 }, (_, i) => intentKeyOf(key, i));
      highest = -1;
      await Promise.all([base.discard(), keys.length === 0 ? undefined : removeAll(store, keys)]);
    },
  };
}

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

async function thawIntent(state: RoundState, roundIndex: number): Promise<Turn | undefined> {
  const { progress } = state;
  if (progress === undefined || progress.canThaw === false) return undefined;
  const intent = await progress.checkpoint.loadIntent(roundIndex);
  if (intent?.round !== state.messages.length) return undefined;
  const carried = fromStepUsage(progress.carried);
  addStepUsage(carried, intent.usage);
  progress.carried = toStepUsage(carried);
  addStepUsage(state.total, intent.usage);
  const { assistant } = intent;
  return { kind: 'tools', blocks: assistant, uses: toolUses(assistant), reasoning: [] };
}

export async function modelTurn(
  state: RoundState,
  roundIndex: number,
  call: () => Promise<GenerateResult>,
): Promise<Turn> {
  const thawed = await thawIntent(state, roundIndex);
  if (thawed !== undefined) return thawed;
  const unsavedBefore = toStepUsage(state.unsaved);
  const res = await call();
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

function heartbeatOf(
  deps: ActivityDeps,
  key: string,
  store: ResultStore,
): StepCheckpoint | undefined {
  if (deps.checkpoint !== undefined || !inActivity()) return undefined;
  return heartbeatCheckpoint(key, store);
}

export function checkpointFor(
  deps: ActivityDeps,
  input: RunAgentStepInput,
): StepProgress | undefined {
  const key = `${input.taskId}:${String(input.resume?.messages.length ?? 0)}`;
  const store = deps.resultStore ?? unavailableResultStore();
  const checkpoint = deps.checkpoint?.(key) ?? heartbeatOf(deps, key, store);
  return checkpoint === undefined ? undefined : withIntents(checkpoint, store, key);
}

const newTurnId = monotonicFactory();

const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

function userTurnIdOf(input: RunAgentStepInput, newId: () => string): string {
  const shared = isRoomTurn(input) && input.omitUserTurn !== true;
  if (shared && input.sourceEventId !== undefined && ULID_RE.test(input.sourceEventId)) {
    return input.sourceEventId;
  }
  return newId();
}

async function persistFinal(
  deps: ActivityDeps,
  input: RunAgentStepInput,
  out: Extract<Loop, { kind: 'final' }>,
  checkpoint: StepCheckpoint | undefined,
): Promise<StepResult> {
  const newId = deps.newId ?? newTurnId;
  const ids = {
    userTurnId: userTurnIdOf(input, newId),
    replyId: newId(),
    deliveryId: newId(),
    callId: ulid(),
  };
  const dropped = async () => {
    await recordFailedUsage(deps, input, { ...emptyUsage(), ...out.result });
    await checkpoint?.discard();
  };
  const write = finalWriter(deps, input, dropped);
  if (isSilentReply(input, out.result.text)) {
    const replied = await write((c) => persistSilent(c, input, out.result, ids));
    return replied === undefined ? { kind: 'silent' } : { kind: 'replied', replyEventId: replied };
  }
  const replyEventId = await write((c) => persist(c, input, out.result, ids, out));
  return { kind: 'replied', replyEventId };
}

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
