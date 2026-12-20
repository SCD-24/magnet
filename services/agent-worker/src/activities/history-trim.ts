import type { ModelBlock, ModelMessage, ToolResultModelBlock } from '@magnet/runtime-contracts';

export const HISTORY_MAX_CHARS = 400_000;
export const MIN_TRIMMABLE_CHARS = 1_000;
const TRIM_STEPS = 4;

export function historyTrimmedText(chars: number): string {
  return `[A tool result of ${chars} characters was removed here to keep the conversation inside the model's context window. Repeat the tool call if you still need it.]`;
}

function resultChars(block: ToolResultModelBlock): number {
  if (block.parts === undefined) return block.content.length;
  return block.parts.reduce((n, p) => n + (p.type === 'text' ? p.text.length : 0), 0);
}

function blockChars(block: ModelBlock): number {
  if (block.type === 'text') return block.text.length;
  if (block.type === 'tool_use')
    return block.name.length + (JSON.stringify(block.input) ?? '').length;
  return resultChars(block);
}

export function historyChars(messages: readonly ModelMessage[]): number {
  return messages.reduce((n, m) => n + m.blocks.reduce((k, b) => k + blockChars(b), 0), 0);
}

function dropped(block: ToolResultModelBlock, chars: number): ToolResultModelBlock {
  const copy = { ...block, content: historyTrimmedText(chars) };
  delete copy.parts;
  return copy;
}

export function trimHistory(messages: readonly ModelMessage[], maxChars: number): ModelMessage[] {
  if (maxChars <= 0) return [...messages];
  const total = historyChars(messages);
  if (total <= maxChars) return [...messages];
  const step = Math.max(1, Math.floor(maxChars / TRIM_STEPS));
  const target = Math.ceil((total - maxChars) / step) * step;
  let freed = 0;
  return messages.map((m, i) => {
    if (i === 0 || i === messages.length - 1 || freed >= target) return m;
    let changed = false;
    const blocks = m.blocks.map((b) => {
      if (b.type !== 'tool_result' || freed >= target) return b;
      const chars = resultChars(b);
      if (chars < MIN_TRIMMABLE_CHARS) return b;
      freed += chars;
      changed = true;
      return dropped(b, chars);
    });
    return changed ? { ...m, blocks } : m;
  });
}
