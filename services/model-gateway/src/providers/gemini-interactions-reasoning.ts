import type { ReasoningParam, ReasoningReply } from './types.js';

/** A thought step as the Interactions API takes it back (stateless, `store: false`). */
export interface GeminiThoughtStep {
  type: 'thought';
  signature: string;
}

/**
 * Tag in `opaque_state` that marks a signature as an Interactions thought step. The OpenAI
 * compatible path stores tool-call signatures under a different `kind`, so state written by one
 * path is never replayed as the other's shape when the operator switches `GEMINI_API`.
 */
const STATE_KIND = 'gemini-interactions-thought';

/**
 * A thought's signature as a neutral reasoning block. `opaque_state` keeps the signature the API
 * needs back with the next request; thought summaries are never requested, so `text` is empty.
 * A thought without a signature cannot be sent back, so it yields nothing.
 * @param signature - the thought step's `signature`.
 * @returns the reasoning block, or undefined when there is no signature.
 */
export function toReasoningReply(signature: unknown): ReasoningReply | undefined {
  if (typeof signature !== 'string' || signature === '') return undefined;
  return {
    type: 'reasoning',
    text: '',
    opaque_state: JSON.stringify({ kind: STATE_KIND, signature }),
  };
}

/**
 * A neutral reasoning block back as the thought step it came from, unchanged.
 * @param b - reasoning block (already filtered to this provider).
 * @returns the thought step, or undefined when the state is not one this adapter wrote.
 */
export function toThoughtStep(b: ReasoningParam): GeminiThoughtStep | undefined {
  try {
    const v = JSON.parse(b.opaque_state) as { kind?: unknown; signature?: unknown } | null;
    if (v?.kind !== STATE_KIND) return undefined;
    if (typeof v.signature !== 'string' || v.signature === '') return undefined;
    return { type: 'thought', signature: v.signature };
  } catch {
    return undefined;
  }
}
