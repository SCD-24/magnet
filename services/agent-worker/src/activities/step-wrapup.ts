import { CancelledFailure } from '@temporalio/activity';
import type { ModelMessage } from '@magnet/runtime-contracts';
import { WRAP_UP_ROUND } from './call-log.js';
import { CUT_OFF_NOTICE } from './final-reply.js';
import { PLATFORM_MARK } from './round-budget.js';
import type { RoundState } from './step-checkpoint.js';
import type { GenerateResult } from './step.js';

/** Reply when the wrap-up call after the tool-round cap yields no text. */
export const TOO_MANY_ROUNDS_TEXT =
  'I stopped after too many tool calls without reaching an answer.';

/** Added to the last user message of the wrap-up call: a handover the user or a follow-up can continue from. */
export const WRAP_UP_INSTRUCTION =
  `${PLATFORM_MARK} You have no tool calls left in this step. Do not call any tools. Answer now ` +
  'with a handover that starts with a status label, DONE, PARTIAL or BLOCKED, then three parts: ' +
  '(1) what you did and found, (2) what you did not do and why, (3) the exact next step, so the ' +
  'user or a follow-up message can continue from there.';

/** Reply when the coordinator asked the step to wrap up and the wrap-up call yields no text. */
export const ASKED_WRAP_UP_TEXT =
  'My coordinator asked me to wrap up and I could not write a handover. My work so far is in this thread.';

/** Added to the last user message when the coordinator asked the step to wrap up (#884). */
export const ASKED_WRAP_UP_INSTRUCTION =
  `${PLATFORM_MARK} Your coordinator is about to stop waiting for you and asks you to wrap up now. ` +
  'Do not call any tools. Answer now with a handover that starts with a status label, DONE, ' +
  'PARTIAL or BLOCKED, then three parts: (1) what you did and found, (2) what you did not do and ' +
  'why, (3) the exact next step, so the coordinator or a follow-up message can continue from there.';

/** Why the step ends with a handover: it ran out of tool rounds, or its coordinator asked. */
export type WrapUpReason = 'cap' | 'asked';

const INSTRUCTION = { cap: WRAP_UP_INSTRUCTION, asked: ASKED_WRAP_UP_INSTRUCTION } as const;
const STOCK = { cap: TOO_MANY_ROUNDS_TEXT, asked: ASKED_WRAP_UP_TEXT } as const;

/** The conversation with the wrap-up instruction merged into its last user message; the input is not mutated. */
function withWrapUp(messages: ModelMessage[], reason: WrapUpReason): ModelMessage[] {
  const text = { type: 'text' as const, text: INSTRUCTION[reason] };
  const last = messages[messages.length - 1];
  if (last?.role !== 'user') return [...messages, { role: 'user', blocks: [text] }];
  return [...messages.slice(0, -1), { ...last, blocks: [...last.blocks, text] }];
}

/** The wrap-up reply text: the stock text when empty, with the cut-off notice when cut off. */
function replyText(reply: GenerateResult, reason: WrapUpReason): string {
  if (reply.text.trim() === '') return STOCK[reason];
  return reply.stopReason === 'max_tokens' ? `${reply.text}\n\n${CUT_OFF_NOTICE}` : reply.text;
}

/**
 * The reply after the tool-round cap: one extra model call, asked to answer now with a handover.
 * It is still offered the tools: they are part of the cached prompt prefix, so dropping them would
 * miss the cache for the whole step. Only its text is used; a tool use in the reply is never run. A failed call never
 * fails the step: the stock cap text is the reply. Temporal cancellation is rethrown.
 * @param state - the round state; its history is left unchanged.
 * @param call - the budgeted model call, run over the state it is given and logged under the round
 * it is given (WRAP_UP_ROUND).
 * @param onError - told of a swallowed failure.
 * @param reason - 'cap' (default) after the tool-round cap; 'asked' when the coordinator asked
 * the step to wrap up (#884), which has its own instruction and stock text.
 * @returns the model's text, or the stock text of the reason when it has none or the call failed.
 */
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
