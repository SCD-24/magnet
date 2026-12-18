import { policyReasonsOf } from '@magnet/runtime-contracts';
import type { ModelMessage, PendingToolUse, StepResult } from '@magnet/runtime-contracts';
import type { QuestionCall } from '../questions/tool.js';
import { Context } from '@temporalio/activity';
import { inActivity } from './checkpoint.js';
import { detachMessages } from './detach-images.js';
import type { LabelsSeen } from './labels-seen.js';
import { stripReasoning } from './reasoning.js';
import type { ToolBatch } from './tools.js';
import { toStepUsage } from './usage.js';
import type { UsageTotal } from './usage.js';

const MS_PER_MINUTE = 60_000;
const TIME_MARGIN_MINUTES = 10;
/**
 * Wall time kept free before the step attempt's time limit: once less is left, the step ends after
 * its current tool round with 'continue', so the next round's model call and tools run in a fresh
 * attempt instead of being cut off by the activity timeout.
 */
export const STEP_TIME_MARGIN_MS = TIME_MARGIN_MINUTES * MS_PER_MINUTE;

/** Whether the step attempt is close enough to its time limit that it should not start another round. */
export type OutOfTime = () => boolean;

/**
 * The step attempt's clock, started now: true once less than STEP_TIME_MARGIN_MS of its time limit
 * is left. Never true without a limit, or with one no longer than the margin.
 * @param deps - the step clock (`now`, else Date.now) and the attempt's time limit (`stepTimeLimitMs`,
 *   else the running activity's start-to-close timeout; none outside an activity).
 * @returns the out-of-time check.
 */
export function attemptClock(deps: { now?: () => number; stepTimeLimitMs?: number }): OutOfTime {
  const clock = deps.now ?? Date.now;
  const startedAt = clock();
  const limit =
    deps.stepTimeLimitMs ?? (inActivity() ? Context.current().info.startToCloseTimeoutMs : 0);
  if (!(limit > STEP_TIME_MARGIN_MS)) return () => false;
  return () => clock() - startedAt >= limit - STEP_TIME_MARGIN_MS;
}

/**
 * The 'continue' end of a tool round that ran into the time margin: a fresh step goes on from
 * `messages`, which hold the round's results. Undefined while there is time left.
 * @param outOfTime - the attempt's clock.
 * @param messages - the conversation including the round's results.
 * @returns the suspension, or undefined.
 */
export function continueIfOutOfTime(
  outOfTime: OutOfTime,
  messages: ModelMessage[],
): Suspended | undefined {
  return outOfTime() ? { kind: 'continue', state: { messages, pending: [] } } : undefined;
}

/** The suspensions a tool round can end in ('continue': the step ran out of wall time). */
export type Suspended = Extract<
  StepResult,
  {
    kind:
      | 'awaiting_approval'
      | 'awaiting_control'
      | 'awaiting_question'
      | 'continue'
      | 'agent_messages'
      | 'delegations';
  }
>;

/**
 * The 'awaiting_question' suspension of an ask_user call that wrote its question. The ask call is
 * answered by the workflow (a tool_result for `toolUseId` in `state.completed` once the user
 * answers or the question expires), so it is in neither the messages' results nor `state.pending`:
 * a resume would otherwise re-propose it and ask again.
 * @param question - the question the step wrote.
 * @param messages - the conversation so far, ending with the assistant turn that holds the ask call.
 * @param pending - calls still waiting (none in practice: an ask shares its round with no call).
 * @returns the suspension.
 */
export function questionSuspension(
  question: QuestionCall,
  messages: ModelMessage[],
  pending: PendingToolUse[] = [],
): Suspended {
  const { toolUseId, questionId, expiresAt } = question;
  return {
    ...{ kind: 'awaiting_question', toolUseId, questionId, expiresAt },
    state: { messages, pending },
  };
}

/**
 * The suspension a finished tool round ends in, if any. A question wins (an ask shares its round
 * with no other call), then delegate calls (message calls of the same round ride along), then
 * message calls, then pending approvals or a control wait.
 * @param done - the round's tool batch.
 * @param messages - the conversation including the round's results.
 * @returns the suspension, or undefined when the round has nothing outstanding.
 */
export function suspensionOf(done: ToolBatch, messages: ModelMessage[]): Suspended | undefined {
  const state = { messages, pending: done.pending };
  const { approvalIds } = done;
  const [question] = done.questionCalls;
  if (question !== undefined) return questionSuspension(question, messages, done.pending);
  if (done.delegateCalls.length > 0 || done.spawnCalls.length > 0) {
    const calls = done.delegateCalls;
    const spawn = done.spawnCalls.length > 0 ? { spawnCalls: done.spawnCalls } : {};
    const messageCalls = done.messageCalls;
    return { kind: 'delegations', calls, ...spawn, messageCalls, approvalIds, state };
  }
  if (done.messageCalls.length > 0) {
    return { kind: 'agent_messages', calls: done.messageCalls, approvalIds, state };
  }
  if (done.pending.length === 0) return undefined;
  if (approvalIds.length === 0) return { kind: 'awaiting_control', state };
  const reasons = policyReasonsOf(done.approvalReasons ?? []);
  const approvalReasons = reasons.length > 0 ? { approvalReasons: reasons } : {};
  return { kind: 'awaiting_approval', approvalIds, state, ...approvalReasons };
}

/**
 * A suspension as returned to the workflow: with the usage so far and whether every label decision
 * of the step so far was complete, and image bytes and reasoning left in this run (reasoning is
 * carried only within one step run, never in workflow state).
 * @param ctx - the step's tool context, which holds the label ledger.
 * @param waiting - the suspension.
 * @param total - usage of the step so far.
 * @returns the suspension with the state to resume from.
 */
export function suspendedLoop(
  ctx: { labels?: LabelsSeen },
  waiting: Suspended,
  total: UsageTotal,
): Suspended {
  const messages = stripReasoning(detachMessages(waiting.state.messages));
  const [usage, taintComplete] = [toStepUsage(total), ctx.labels?.incomplete !== true];
  return { ...waiting, state: { ...waiting.state, messages, usage, taintComplete } };
}
