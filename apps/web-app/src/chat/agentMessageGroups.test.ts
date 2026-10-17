import type { Turn } from './chatState';
import { groupTurns } from './agentMessageGroups';

function msg(id: string, correlationId?: string): Turn {
  return { id, role: 'agent-message', text: id, correlationId };
}

const user = (id: string): Turn => ({ id, role: 'user', text: id });

describe('groupTurns', () => {
  it('keeps plain turns in place with their index', () => {
    const entries = groupTurns([user('u1'), user('u2')]);
    expect(entries.map((e) => e.type === 'turn' && e.index)).toEqual([0, 1]);
  });

  it('groups messages of one correlation id under the first one, in order', () => {
    const entries = groupTurns([msg('m1', 'c1'), user('u1'), msg('m2', 'c1'), msg('m3', 'c1')]);
    expect(entries).toHaveLength(2);
    const chain = entries[0];
    expect(chain.type === 'chain' && chain.chain.root.id).toBe('m1');
    expect(chain.type === 'chain' && chain.chain.replies.map((t) => t.id)).toEqual(['m2', 'm3']);
    expect(entries[1]).toMatchObject({ type: 'turn', index: 1 });
  });

  it('keeps different correlation ids as separate chains', () => {
    const entries = groupTurns([msg('m1', 'c1'), msg('m2', 'c2'), msg('m3', 'c1')]);
    expect(entries.map((e) => e.type === 'chain' && e.chain.root.id)).toEqual(['m1', 'm2']);
    const first = entries[0];
    expect(first.type === 'chain' && first.chain.replies.map((t) => t.id)).toEqual(['m3']);
  });

  it('never groups messages without a correlation id', () => {
    const entries = groupTurns([msg('m1'), msg('m2')]);
    expect(entries).toHaveLength(2);
    expect(entries.every((e) => e.type === 'chain' && e.chain.replies.length === 0)).toBe(true);
  });
});
