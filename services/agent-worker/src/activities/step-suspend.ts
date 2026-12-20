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
export const STEP_TIME_MARGIN_MS = TIME_MARGIN_MINUTES * MS_PER_MINUTE;

export type OutOfTime = () => boolean;

export function attemptClock(deps: { now?: () => number; stepTimeLimitMs?: number }): OutOfTime {
  const clock = deps.now ?? Date.now;
  const startedAt = clock();
  const limit =
    deps.stepTimeLimitMs ?? (inActivity() ? Context.current().info.startToCloseTimeoutMs : 0);
  if (!(limit > STEP_TIME_MARGIN_MS)) return () => false;
  return () => clock() - startedAt >= limit - STEP_TIME_MARGIN_MS;
}

export function continueIfOutOfTime(
  outOfTime: OutOfTime,
  messages: ModelMessage[],
): Suspended | undefined {
  return outOfTime() ? { kind: 'continue', state: { messages, pending: [] } } : undefined;
}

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

export function suspendedLoop(
  ctx: { labels?: LabelsSeen },
  waiting: Suspended,
  total: UsageTotal,
): Suspended {
  const messages = stripReasoning(detachMessages(waiting.state.messages));
  const [usage, taintComplete] = [toStepUsage(total), ctx.labels?.incomplete !== true];
  return { ...waiting, state: { ...waiting.state, messages, usage, taintComplete } };
}
