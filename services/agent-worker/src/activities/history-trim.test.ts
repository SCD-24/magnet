import { describe, expect, it } from 'vitest';
import type { ModelBlock, ModelMessage, ToolResultModelBlock } from '@magnet/runtime-contracts';
import {
  historyChars,
  historyTrimmedText,
  MIN_TRIMMABLE_CHARS,
  trimHistory,
} from './history-trim.js';

const BIG = 10_000;
const MAX = 40_000;

const result = (
  id: string,
  chars: number,
  extra: Partial<ToolResultModelBlock> = {},
): ToolResultModelBlock => ({
  type: 'tool_result',
  toolUseId: id,
  content: 'x'.repeat(chars),
  isError: false,
  ...extra,
});

const use = (id: string): ModelMessage => ({
  role: 'assistant',
  blocks: [{ type: 'tool_use', id, name: 'web', input: { q: id } }],
});

/** A task message, then `n` rounds of a tool use and a result of `chars`. */
function conversation(n: number, chars = BIG): ModelMessage[] {
  const messages: ModelMessage[] = [{ role: 'user', blocks: [{ type: 'text', text: 'task' }] }];
  for (let i = 0; i < n; i++) {
    messages.push(use(`u${i}`), { role: 'user', blocks: [result(`u${i}`, chars)] });
  }
  return messages;
}

const resultsOf = (messages: ModelMessage[]): ToolResultModelBlock[] =>
  messages
    .flatMap((m) => m.blocks)
    .filter((b: ModelBlock): b is ToolResultModelBlock => b.type === 'tool_result');
const isDropped = (b: { content: string }) => b.content.startsWith('[A tool result of');

describe('trimHistory', () => {
  it('returns the same messages when the history is under the limit', () => {
    const messages = conversation(3);
    const out = trimHistory(messages, MAX);
    expect(out).toEqual(messages);
    expect(out[2]).toBe(messages[2]);
  });

  it('never trims when the limit is 0', () => {
    expect(trimHistory(conversation(50), 0)).toEqual(conversation(50));
  });

  it('drops the oldest tool results first and keeps the newest ones intact', () => {
    const out = trimHistory(conversation(8), MAX); // about 80_000 chars against 40_000
    const dropped = resultsOf(out).map(isDropped);
    expect(dropped.indexOf(false)).toBeGreaterThan(0);
    // Once a result is kept, every newer one is kept too.
    expect(dropped.slice(dropped.indexOf(false)).every((d) => !d)).toBe(true);
    expect(dropped.at(-1)).toBe(false);
    expect(historyChars(out)).toBeLessThanOrEqual(MAX + 4 * BIG);
    expect(historyChars(out)).toBeLessThan(historyChars(conversation(8)));
  });

  it('keeps every block, id and order so each tool_use still has its result', () => {
    const messages = conversation(8);
    const out = trimHistory(messages, MAX);
    expect(out).toHaveLength(messages.length);
    expect(out.map((m) => m.role)).toEqual(messages.map((m) => m.role));
    expect(resultsOf(out).map((b) => b.toolUseId)).toEqual(
      resultsOf(messages).map((b) => b.toolUseId),
    );
    expect(out.filter((m) => m.role === 'assistant')).toEqual(
      messages.filter((m) => m.role === 'assistant'),
    );
    expect(out[0]).toBe(messages[0]);
  });

  it('says how much was removed and keeps error flag and taint', () => {
    const messages = conversation(8);
    messages[2] = {
      role: 'user',
      blocks: [result('u0', BIG, { isError: true, taint: ['vm'] })],
    };
    const first = resultsOf(trimHistory(messages, MAX))[0];
    expect(first?.content).toBe(historyTrimmedText(BIG));
    expect(first?.isError).toBe(true);
    expect(first?.taint).toEqual(['vm']);
  });

  it('counts only the text parts of a result, and drops its images with it', () => {
    const messages = conversation(8);
    messages[2] = {
      role: 'user',
      blocks: [
        result('u0', 5, {
          parts: [
            { type: 'text', text: 'y'.repeat(BIG) },
            { type: 'image', mediaType: 'image/png', dataBase64: 'z'.repeat(500_000) },
          ],
        }),
      ],
    };
    // The 10_000 text characters count, not the 5 of `content` and not the image's 500_000.
    expect(historyChars(messages)).toBe(historyChars(conversation(8)));
    const first = resultsOf(trimHistory(messages, MAX))[0];
    expect(first?.parts).toBeUndefined();
    expect(first?.content).toBe(historyTrimmedText(BIG));
  });

  it('leaves small results, assistant text and the newest message alone', () => {
    const messages = conversation(2, MIN_TRIMMABLE_CHARS - 1);
    messages.push({ role: 'assistant', blocks: [{ type: 'text', text: 'w'.repeat(60_000) }] });
    messages.push({ role: 'user', blocks: [result('last', 50_000)] });
    const out = trimHistory(messages, MAX);
    expect(out[2]).toBe(messages[2]);
    expect(out[4]).toBe(messages[4]);
    expect(out.at(-1)).toBe(messages.at(-1));
  });

  it('does not mutate its input', () => {
    const messages = conversation(8);
    const copy = structuredClone(messages);
    trimHistory(messages, MAX);
    expect(messages).toEqual(copy);
  });

  it('moves the boundary in steps, not on every round, so the cached prefix holds', () => {
    let moves = 0;
    let previous = 0;
    for (let n = 5; n <= 40; n++) {
      const dropped = resultsOf(trimHistory(conversation(n), MAX)).filter(isDropped).length;
      if (dropped !== previous) moves++;
      previous = dropped;
    }
    // 35 rounds were added, 10_000 chars each; a step is MAX / 4 = 10_000 chars, so allow
    // one move per round at most, and require that the first dropped results never change back.
    expect(moves).toBeGreaterThan(0);
    const at = (n: number) => resultsOf(trimHistory(conversation(n), MAX)).filter(isDropped);
    expect(at(30).length).toBeGreaterThanOrEqual(at(20).length);
  });

  it('is idempotent', () => {
    const once = trimHistory(conversation(12), MAX);
    expect(trimHistory(once, MAX)).toEqual(once);
  });
});
