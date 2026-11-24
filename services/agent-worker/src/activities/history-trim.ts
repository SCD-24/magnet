import type { ModelBlock, ModelMessage, ToolResultModelBlock } from '@magnet/runtime-contracts';

/**
 * Characters of conversation history (message text, tool inputs and tool results, images not
 * counted) a model call carries before the oldest tool results are dropped from its request.
 * About 100k tokens at 3-4 characters per token, leaving room for the system prompt, the tools and
 * the reply inside a 200k window. Characters, not tokens: the worker has no tokenizer.
 */
export const HISTORY_MAX_CHARS = 400_000;
/** A tool result shorter than this is never dropped: the marker would save next to nothing. */
export const MIN_TRIMMABLE_CHARS = 1_000;
/** The dropped amount moves in steps of this share of the limit, so the cached prefix holds. */
const TRIM_STEPS = 4;

/** What replaces the content of a tool result that was dropped to keep the history in bounds. */
export function historyTrimmedText(chars: number): string {
  return `[A tool result of ${chars} characters was removed here to keep the conversation inside the model's context window. Repeat the tool call if you still need it.]`;
}

function resultChars(block: ToolResultModelBlock): number {
  // Structured parts take precedence over `content`; images are not counted.
  if (block.parts === undefined) return block.content.length;
  return block.parts.reduce((n, p) => n + (p.type === 'text' ? p.text.length : 0), 0);
}

function blockChars(block: ModelBlock): number {
  if (block.type === 'text') return block.text.length;
  if (block.type === 'tool_use')
    return block.name.length + (JSON.stringify(block.input) ?? '').length;
  return resultChars(block);
}

/** Characters of the conversation history, as `promptSize.historyChars` counts them. */
export function historyChars(messages: readonly ModelMessage[]): number {
  return messages.reduce((n, m) => n + m.blocks.reduce((k, b) => k + blockChars(b), 0), 0);
}

function dropped(block: ToolResultModelBlock, chars: number): ToolResultModelBlock {
  const copy = { ...block, content: historyTrimmedText(chars) };
  delete copy.parts;
  return copy;
}

/**
 * The conversation with its oldest tool results dropped once it is over `maxChars`, so a very long
 * step does not overflow the model's context window. Only the content of a tool result goes (it
 * becomes a marker, its images with it); every block stays, so each tool_use keeps its tool_result
 * and the order, ids, error flags and taint are as they were. The first message, the assistant's
 * own text and tool inputs, results under MIN_TRIMMABLE_CHARS and the newest message are kept.
 *
 * Stateless, applied to each request and never to the step's own state or its checkpoint. To keep a
 * provider's prompt cache matching, what is dropped grows in steps of `maxChars / 4`: results go
 * oldest first until the dropped characters reach the overshoot, rounded up to a step, so the
 * request's prefix stays byte-identical from call to call between two steps.
 * @param messages - the conversation; not mutated.
 * @param maxChars - the history size above which results are dropped; 0 or less = never.
 * @returns a new array: copies of the messages that lost a result, the others unchanged.
 */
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
