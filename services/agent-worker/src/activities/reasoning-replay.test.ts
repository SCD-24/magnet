import type { ModelMessage } from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import { assistantMessage, reasoningIn } from './reasoning.js';
import { replayableReasoning } from './reasoning-replay.js';

const thought = (opaqueState: string) => [{ provider: 'anthropic', text: '', opaqueState }];
const said = (text: string, sig: string) =>
  assistantMessage([{ type: 'text', text }], thought(sig));
const result = (content: string): ModelMessage => ({
  role: 'user',
  blocks: [{ type: 'tool_result', toolUseId: 't', content, isError: false }],
});
const task: ModelMessage = { role: 'user', blocks: [{ type: 'text', text: 'task' }] };
const sigs = (messages: ModelMessage[]) =>
  messages.flatMap((m) => reasoningIn(m).map((r) => r.opaqueState));

describe('replayableReasoning', () => {
  const round1 = [task, said('a', 's1'), result('big result')];
  const round2 = [...round1, said('b', 's2'), result('r2')];

  it('sends every block back while nothing earlier changed', () => {
    const first = replayableReasoning(round1, []);
    expect(sigs(first)).toEqual(['s1']);
    // An equal copy of an earlier message (rebuilt by trimming) is not a change.
    const copy = [...round2.slice(0, 2), result('big result'), ...round2.slice(3)];
    expect(sigs(replayableReasoning(copy, first))).toEqual(['s1', 's2']);
  });

  it('drops the reasoning after an edited message, then keeps reasoning made on the edit', () => {
    const first = replayableReasoning(round1, []);
    const trimmed = [...round2.slice(0, 2), result('[trimmed]'), ...round2.slice(3)];
    const second = replayableReasoning(trimmed, first);
    expect(sigs(second)).toEqual(['s1']);
    // s2 stays dropped; s3 answered the trimmed conversation, so it goes back.
    const third = replayableReasoning([...trimmed, said('c', 's3'), result('r3')], second);
    expect(sigs(third)).toEqual(['s1', 's3']);
  });

  it('drops reasoning after a message the view no longer has', () => {
    const first = replayableReasoning(round2, []);
    expect(sigs(replayableReasoning([task, said('a', 's1')], first))).toEqual(['s1']);
  });
});
