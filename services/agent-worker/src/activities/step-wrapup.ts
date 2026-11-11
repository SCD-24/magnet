import { CancelledFailure } from '@temporalio/activity';
import type { ModelMessage } from '@magnet/runtime-contracts';
import { WRAP_UP_ROUND } from './call-log.js';
import { CUT_OFF_NOTICE } from './final-reply.js';
import type { RoundState } from './step-checkpoint.js';
import type { GenerateResult } from './step.js';

/** Reply when the wrap-up call after the tool-round cap yields no text. */
export const TOO_MANY_ROUNDS_TEXT =
  'I stopped after too many tool calls without reaching an answer.';

/** Added to the last user message of the wrap-up call. */
export const WRAP_UP_INSTRUCTION =
  'You have no tool calls left. Do not call any tools. Answer now with what you found, ' +
  'and say plainly what you could not finish.';

/** The conversation with the wrap-up instruction merged into its last user message; the input is not mutated. */
function withWrapUp(messages: ModelMessage[]): ModelMessage[] {
  const text = { type: 'text' as const, text: WRAP_UP_INSTRUCTION };
  const last = messages[messages.length - 1];
  if (last?.role !== 'user') return [...messages, { role: 'user', blocks: [text] }];
  return [...messages.slice(0, -1), { ...last, blocks: [...last.blocks, text] }];
}

/** The wrap-up reply text: the stock text when empty, with the cut-off notice when cut off. */
function replyText(reply: GenerateResult): string {
  if (reply.text.trim() === '') return TOO_MANY_ROUNDS_TEXT;
  return reply.stopReason === 'max_tokens' ? `${reply.text}\n\n${CUT_OFF_NOTICE}` : reply.text;
}

/**
 * The reply after the tool-round cap: one extra model call, still offered the tools, asked to
 * answer now. Only its text is used; a tool use in the reply is never run. A failed call never
 * fails the step: the stock cap text is the reply. Temporal cancellation is rethrown.
 * @param state - the round state; its history is left unchanged.
 * @param call - the budgeted model call, run over the state it is given and logged under the round
 * it is given (WRAP_UP_ROUND).
 * @param onError - told of a swallowed failure.
 * @returns the model's text, or the stock cap text when it has none or the call failed.
 */
export async function wrapUpReply(
  state: RoundState,
  call: (s: RoundState, round: number) => Promise<GenerateResult>,
  onError?: (error: unknown) => void,
): Promise<string> {
  try {
    const wrapUp = { ...state, messages: withWrapUp(state.messages) };
    return replyText(await call(wrapUp, WRAP_UP_ROUND));
  } catch (error) {
    if (error instanceof CancelledFailure) throw error;
    onError?.(error);
    return TOO_MANY_ROUNDS_TEXT;
  }
}
