/**
 * Reasoning blocks a step carries between its own model calls. A provider that needs its reasoning
 * back across tool rounds gets it unchanged on the assistant message that produced it. They live
 * beside the message's blocks (never in them), so history, suspended state and every block reader
 * stay as they were. They are dropped when another provider serves the step, when an earlier
 * message changes (see reasoning-replay.ts) and when the attempt ends (no checkpoint keeps them).
 */
import type { ModelBlock, ModelMessage } from '@magnet/runtime-contracts';
import type { ResponseBlock } from './model-blocks.js';

/** A model's reasoning state (mirrors the proto ReasoningBlock); `opaqueState` is never read. */
export interface ReasoningBlock {
  provider: string;
  text: string;
  opaqueState: string;
}

/** A model message with the reasoning of the call that produced it (assistant messages only). */
type ReasoningMessage = ModelMessage & { reasoning?: ReasoningBlock[] };

/** The reasoning blocks of a gateway reply, in order. */
export function reasoningOf(blocks: ResponseBlock[] | undefined): ReasoningBlock[] {
  const out: ReasoningBlock[] = [];
  for (const { block } of blocks ?? []) {
    if (block.case !== 'reasoning') continue;
    const v = (block.value ?? {}) as Partial<ReasoningBlock>;
    out.push({ provider: v.provider ?? '', text: v.text ?? '', opaqueState: v.opaqueState ?? '' });
  }
  return out;
}

/** The reasoning carried on a message; empty when it has none. */
export function reasoningIn(message: ModelMessage): ReasoningBlock[] {
  return (message as ReasoningMessage).reasoning ?? [];
}

/** The `reasoning` field of a record, absent when there is none. */
function reasoningField(reasoning: ReasoningBlock[] | undefined): {
  reasoning?: ReasoningBlock[];
} {
  return reasoning === undefined || reasoning.length === 0 ? {} : { reasoning };
}

/** A round's assistant message, carrying its reasoning when it has some. */
export function assistantMessage(blocks: ModelBlock[], reasoning?: ReasoningBlock[]): ModelMessage {
  const message: ReasoningMessage = { role: 'assistant', blocks, ...reasoningField(reasoning) };
  return message;
}

/** The message without its reasoning (the same object when it carries none). */
function withoutReasoning(message: ModelMessage): ModelMessage {
  return reasoningIn(message).length === 0
    ? message
    : { role: message.role, blocks: message.blocks };
}

/**
 * Drop, in place, the reasoning another provider than `provider` produced: only the provider that
 * made a block can read it. A reply that names no provider drops nothing.
 */
export function dropForeignReasoning(messages: ModelMessage[], provider: string | undefined): void {
  if (provider === undefined || provider === '') return;
  for (const [i, m] of messages.entries()) {
    const kept = reasoningIn(m).filter((r) => r.provider === provider);
    if (kept.length === reasoningIn(m).length) continue;
    messages[i] = kept.length === 0 ? withoutReasoning(m) : { ...m, ...reasoningField(kept) };
  }
}

/** The conversation without any reasoning: what leaves the step (a suspension's state). */
export function stripReasoning(messages: readonly ModelMessage[]): ModelMessage[] {
  return messages.map(withoutReasoning);
}
