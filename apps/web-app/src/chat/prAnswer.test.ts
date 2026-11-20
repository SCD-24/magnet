import type { Approval } from '../api';
import { approveWith, asksOnce, withPrAnswer } from './prAnswer';

const APPROVAL: Approval = {
  id: 'P1',
  taskId: 'T',
  agentId: 'A',
  threadId: 'TH',
  action: { toolRef: 'git.open_pr', destination: 'git.example.org', arguments: {} },
  riskClass: 'write_reversible',
  actionHash: 'h',
  status: 'pending',
  expiresAt: '2030-01-01T00:10:00Z',
  decidedAt: null,
};
const ASK_ONCE: Approval = { ...APPROVAL, prStage: 'open_pr', prAskOnce: true };

describe('asksOnce', () => {
  it('is true only for an ask-once open_pr approval', () => {
    expect(asksOnce(ASK_ONCE)).toBe(true);
    expect(asksOnce({ ...ASK_ONCE, prAskOnce: false })).toBe(false);
    expect(asksOnce({ ...ASK_ONCE, prStage: 'merge_pr' })).toBe(false);
    expect(asksOnce({ ...ASK_ONCE, prStage: null })).toBe(false);
    expect(asksOnce(APPROVAL)).toBe(false);
  });
});

describe('approveWith', () => {
  it('passes the choice for an ask-once approval and nothing else for any other', () => {
    const onDecide = jest.fn();
    approveWith(onDecide, ASK_ONCE, false, 'auto');
    expect(onDecide).toHaveBeenLastCalledWith(true, false, 'auto');
    approveWith(onDecide, { ...ASK_ONCE, prStage: 'merge_pr' }, true, 'auto');
    expect(onDecide).toHaveBeenLastCalledWith(true, true);
    approveWith(onDecide, APPROVAL, false, 'auto');
    expect(onDecide).toHaveBeenLastCalledWith(true, false);
  });
});

describe('withPrAnswer', () => {
  const approve = { approve: true, actionHash: 'h', alwaysAllow: false };

  it('adds the choice to an approval', () => {
    expect(withPrAnswer(approve, 'auto')).toEqual({ ...approve, prAnswer: 'auto' });
    expect(withPrAnswer(approve, 'ask')).toEqual({ ...approve, prAnswer: 'ask' });
  });

  it('leaves a denial and a decision with no choice as they are', () => {
    const deny = { approve: false, actionHash: 'h' };
    expect(withPrAnswer(deny, 'auto')).toBe(deny);
    expect(withPrAnswer(approve)).toBe(approve);
  });
});
