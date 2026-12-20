import { CancelledFailure } from '@temporalio/activity';
import type { ModelMessage } from '@magnet/runtime-contracts';
import { WRAP_UP_ROUND } from './call-log.js';
import { CUT_OFF_NOTICE } from './final-reply.js';
import { PLATFORM_MARK } from './round-budget.js';
import type { RoundState } from './step-checkpoint.js';
import type { GenerateResult } from './step.js';

export const TOO_MANY_ROUNDS_TEXT =
  'I stopped after too many tool calls without reaching an answer.';

export const WRAP_UP_INSTRUCTION =
  `${PLATFORM_MARK} You have no tool calls left in this step. Do not call any tools. Answer now ` +
  'with a handover that starts with a status label, DONE, PARTIAL or BLOCKED, then three parts: ' +
  '(1) what you did and found, (2) what you did not do and why, (3) the exact next step, so the ' +
  'user or a follow-up message can continue from there.';

export const ASKED_WRAP_UP_TEXT =
  'My coordinator asked me to wrap up and I could not write a handover. My work so far is in this thread.';

export const ASKED_WRAP_UP_INSTRUCTION =
  `${PLATFORM_MARK} Your coordinator is about to stop waiting for you and asks you to wrap up now. ` +
  'Do not call any tools. Answer now with a handover that starts with a status label, DONE, ' +
  'PARTIAL or BLOCKED, then three parts: (1) what you did and found, (2) what you did not do and ' +
  'why, (3) the exact next step, so the coordinator or a follow-up message can continue from there.';

export type WrapUpReason = 'cap' | 'asked';

const INSTRUCTION = { cap: WRAP_UP_INSTRUCTION, asked: ASKED_WRAP_UP_INSTRUCTION } as const;
const STOCK = { cap: TOO_MANY_ROUNDS_TEXT, asked: ASKED_WRAP_UP_TEXT } as const;

function withWrapUp(messages: ModelMessage[], reason: WrapUpReason): ModelMessage[] {
  const text = { type: 'text' as const, text: INSTRUCTION[reason] };
  const last = messages[messages.length - 1];
  if (last?.role !== 'user') return [...messages, { role: 'user', blocks: [text] }];
  return [...messages.slice(0, -1), { ...last, blocks: [...last.blocks, text] }];
}

function replyText(reply: GenerateResult, reason: WrapUpReason): string {
  if (reply.text.trim() === '') return STOCK[reason];
  return reply.stopReason === 'max_tokens' ? `${reply.text}\n\n${CUT_OFF_NOTICE}` : reply.text;
}

export async function wrapUpReply(
  state: RoundState,
  call: (s: RoundState, round: number) => Promise<GenerateResult>,
  onError?: (error: unknown) => void,
  reason: WrapUpReason = 'cap',
): Promise<string> {
  try {
    const wrapUp = { ...state, messages: withWrapUp(state.messages, reason) };
    return replyText(await call(wrapUp, WRAP_UP_ROUND), reason);
  } catch (error) {
    if (error instanceof CancelledFailure) throw error;
    onError?.(error);
    return STOCK[reason];
  }
}
