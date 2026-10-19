import { withUserContext } from '@magnet/db';
import type { ModelMessage, RunAgentStepInput, StepResult } from '@magnet/runtime-contracts';
import { ulid } from 'ulid';
import type { StepUsage } from '@magnet/runtime-contracts';
import { heartbeatCheckpoint, inActivity } from './checkpoint.js';
import type { CheckpointRound, CheckpointState, StepCheckpoint } from './checkpoint.js';
import type { StepBudget } from './budget.js';
import { persist } from './step-events.js';
import type { ActivityDeps, Loop } from './step.js';
import type { ToolContext, ToolResultBlock } from './tools.js';
import { addStepUsage, fromStepUsage, newUsageTotal, toStepUsage } from './usage.js';
import type { UsageTotal } from './usage.js';

/** Checkpointing of a step attempt: where it saves, and what earlier attempts already paid. */
export interface Progress {
  checkpoint: StepCheckpoint;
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
}

/** Rebuild the conversation of the checkpointed rounds on top of the starting messages. */
export async function restore(
  checkpoint: StepCheckpoint | undefined,
  messages: ModelMessage[],
): Promise<CheckpointState | undefined> {
  const saved = await checkpoint?.load();
  for (const r of saved?.rounds ?? []) {
    messages.push({ role: 'assistant', blocks: r.assistant });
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
  state.unsaved = newUsageTotal();
  // Actions of the saved rounds are in the checkpoint, so no retry proposes them again.
  ctx.executed = progress.startExecuted;
}

/** The checkpoint of this step: the injected one, else the running activity's heartbeat details. */
export function checkpointFor(
  deps: ActivityDeps,
  input: RunAgentStepInput,
): StepCheckpoint | undefined {
  const key = `${input.taskId}:${String(input.resume?.messages.length ?? 0)}`;
  if (deps.checkpoint !== undefined) return deps.checkpoint(key);
  return inActivity() ? heartbeatCheckpoint(key, deps.resultStore) : undefined;
}

/** Persist the final reply of a step (a suspension is returned as it is) and drop its checkpoint. */
export async function finish(
  deps: ActivityDeps,
  input: RunAgentStepInput,
  out: Loop,
  checkpoint: StepCheckpoint | undefined,
): Promise<StepResult> {
  let result: StepResult = out as StepResult;
  if (out.kind === 'final') {
    const ids = {
      userTurnId: (deps.newId ?? ulid)(),
      replyId: (deps.newId ?? ulid)(),
      callId: ulid(),
    };
    const replyEventId = await withUserContext(deps.pool, input.userId, (c) =>
      persist(c, input, out.result, ids, out.taint),
    );
    result = { kind: 'replied', replyEventId };
  }
  await checkpoint?.discard();
  return result;
}
