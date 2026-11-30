/**
 * Which carried reasoning a model call may send back. A provider binds a reasoning block to the
 * conversation before it: once an earlier message changes (an old tool result trimmed, a screenshot
 * detached), sending a later block back is refused, and the step fails. Dropping reasoning is
 * always safe; so every block after the first message that differs from the previous call's is
 * dropped, and a dropped block is never sent again. Blocks before that message go as they went.
 */
import { isDeepStrictEqual } from 'node:util';
import type { ModelMessage } from '@magnet/runtime-contracts';
import { reasoningIn } from './reasoning.js';

function sameContent(a: ModelMessage, b: ModelMessage): boolean {
  return a.role === b.role && (a.blocks === b.blocks || isDeepStrictEqual(a.blocks, b.blocks));
}

/** Index of the first message of `view` that is not as `sent` had it; `sent.length` if none. */
function firstEdit(view: readonly ModelMessage[], sent: readonly ModelMessage[]): number {
  for (const [i, m] of sent.entries()) {
    const now = view[i];
    if (now === undefined || !sameContent(now, m)) return i;
  }
  return sent.length;
}

function withReasoning(m: ModelMessage, keep: boolean): ModelMessage {
  const current = reasoningIn(m);
  if (keep || current.length === 0) return m;
  return { role: m.role, blocks: m.blocks };
}

/**
 * The messages of the next model call with only the reasoning that is still bound to its
 * conversation. A message before the first edit keeps its reasoning only if the previous call sent
 * it; a message after it keeps none, except the messages new since that call when nothing was
 * edited (they were produced on exactly the conversation sent).
 * @param view - the next call's messages (after trimming and image detaching).
 * @param sent - the messages the previous call of this attempt sent; [] for the first call.
 * @returns the messages to send.
 */
export function replayableReasoning(
  view: readonly ModelMessage[],
  sent: readonly ModelMessage[],
): ModelMessage[] {
  const edit = firstEdit(view, sent);
  const edited = edit < sent.length;
  return view.map((m, i) => {
    if (i < edit) return withReasoning(m, reasoningIn(sent[i] as ModelMessage).length > 0);
    return withReasoning(m, !edited && i >= sent.length);
  });
}
