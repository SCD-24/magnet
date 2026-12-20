import type { ModelBlock, ModelMessage } from '@magnet/runtime-contracts';
import type { ResponseBlock } from './model-blocks.js';

export interface ReasoningBlock {
  provider: string;
  text: string;
  opaqueState: string;
}

type ReasoningMessage = ModelMessage & { reasoning?: ReasoningBlock[] };

export function reasoningOf(blocks: ResponseBlock[] | undefined): ReasoningBlock[] {
  const out: ReasoningBlock[] = [];
  for (const { block } of blocks ?? []) {
    if (block.case !== 'reasoning') continue;
    const v = (block.value ?? {}) as Partial<ReasoningBlock>;
    out.push({ provider: v.provider ?? '', text: v.text ?? '', opaqueState: v.opaqueState ?? '' });
  }
  return out;
}

export function reasoningIn(message: ModelMessage): ReasoningBlock[] {
  return (message as ReasoningMessage).reasoning ?? [];
}

function reasoningField(reasoning: ReasoningBlock[] | undefined): {
  reasoning?: ReasoningBlock[];
} {
  return reasoning === undefined || reasoning.length === 0 ? {} : { reasoning };
}

export function assistantMessage(blocks: ModelBlock[], reasoning?: ReasoningBlock[]): ModelMessage {
  const message: ReasoningMessage = { role: 'assistant', blocks, ...reasoningField(reasoning) };
  return message;
}

function withoutReasoning(message: ModelMessage): ModelMessage {
  return reasoningIn(message).length === 0
    ? message
    : { role: message.role, blocks: message.blocks };
}

export function dropForeignReasoning(messages: ModelMessage[], provider: string | undefined): void {
  if (provider === undefined || provider === '') return;
  for (const [i, m] of messages.entries()) {
    const kept = reasoningIn(m).filter((r) => r.provider === provider);
    if (kept.length === reasoningIn(m).length) continue;
    messages[i] = kept.length === 0 ? withoutReasoning(m) : { ...m, ...reasoningField(kept) };
  }
}

export function stripReasoning(messages: readonly ModelMessage[]): ModelMessage[] {
  return messages.map(withoutReasoning);
}
