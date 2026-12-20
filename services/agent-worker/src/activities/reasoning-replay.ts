import { isDeepStrictEqual } from 'node:util';
import type { ModelMessage } from '@magnet/runtime-contracts';
import { reasoningIn } from './reasoning.js';

function sameContent(a: ModelMessage, b: ModelMessage): boolean {
  return a.role === b.role && (a.blocks === b.blocks || isDeepStrictEqual(a.blocks, b.blocks));
}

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
