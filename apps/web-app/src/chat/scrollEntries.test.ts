import type { Turn } from './chatState';
import { scrollEntries } from './scrollEntries';

const turn = (id: string, role: Turn['role'], text = id): Turn => ({ id, role, text });

const keys = (turns: Turn[]): string[] => scrollEntries(turns, undefined).map((entry) => entry.key);

describe('scrollEntries', () => {
  it('keeps the key of a send error whose positional id a replay renumbers', () => {
    const before = keys([turn('send-error-1', 'error', 'Error: boom')]);
    const after = keys([turn('old', 'agent'), turn('send-error-2', 'error', 'Error: boom')]);
    expect(after[1]).toBe(before[0]);
  });

  it('tells equal positional turns apart, counting from the newest', () => {
    const one = keys([turn('cancelled-1', 'note', 'Stopped')]);
    const two = keys([
      turn('cancelled-1', 'note', 'Stopped'),
      turn('cancelled-2', 'note', 'Stopped'),
    ]);
    expect(two[1]).toBe(one[0]);
    expect(two[0]).not.toBe(two[1]);
  });

  it('lists every message of a chain and marks approval cards', () => {
    const message = (id: string): Turn => ({
      ...turn(id, 'agent-message'),
      correlationId: 'C',
    });
    const approvals = { state: { approvals: [{ id: 'AP' }] } } as never;
    const [chain, card] = scrollEntries([message('m1'), message('m2')], approvals);
    expect(chain).toMatchObject({ key: 'm1', also: ['m2'] });
    expect(card).toMatchObject({ key: 'approval:AP', card: true });
  });
});
