import type { ReasoningParam, ReasoningReply } from './types.js';

export interface GeminiThoughtStep {
  type: 'thought';
  signature: string;
}

const STATE_KIND = 'gemini-interactions-thought';

export function toReasoningReply(signature: unknown): ReasoningReply | undefined {
  if (typeof signature !== 'string' || signature === '') return undefined;
  return {
    type: 'reasoning',
    text: '',
    opaque_state: JSON.stringify({ kind: STATE_KIND, signature }),
  };
}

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
