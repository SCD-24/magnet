import { ApiError } from '../../api';
import { approvalDomId } from '../ApprovalCard';
import { ADA, BOB, setup } from './agentCommands-harness';

const FIGURES = {
  calls: 2,
  input_tokens: 1000,
  output_tokens: 50,
  cost_usd_micros: 1_500_000,
  cost_complete: true,
};

function approval(id: string, agentId: string) {
  const action = { toolRef: 'mail.send', destination: id, arguments: {} };
  return { id, agentId, riskClass: 'spend', action };
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('/usage', () => {
  it('shows the period, the totals and the models by cost', async () => {
    const cheap = { ...FIGURES, provider: '', model: 'small', cost_usd_micros: 1 };
    const getAgentUsage = jest.fn().mockResolvedValue({
      from: '2026-11-01T00:00:00Z',
      to: '2026-12-01T00:00:00Z',
      totals: FIGURES,
      by_model: [cheap, { ...FIGURES, provider: 'anthropic', model: 'opus' }],
    });
    const { send, last } = setup({ getAgentUsage });
    await send('/cost');
    expect(last().title).toBe('Usage of @ada, 2026-11-01 to 2026-12-01');
    expect(last().body).toBe('2 calls, 1,000 in, 50 out, $1.50');
    expect(last().items?.map((item) => item.label)).toEqual(['anthropic/opus', 'small']);
  });

  it('reports a failure', async () => {
    const getAgentUsage = jest.fn().mockRejectedValue(new ApiError(401, 'unauthorized'));
    const { send, last } = setup({ getAgentUsage });
    await send('/usage');
    expect(last()).toMatchObject({ body: 'Your session expired. Sign in again.', tone: 'error' });
  });
});

describe('/approvals', () => {
  const listApprovals = jest.fn(async ({ after }: { after?: string }) =>
    after
      ? { approvals: [approval('p2', BOB.id)], nextAfter: null }
      : { approvals: [approval('p1', ADA.id)], nextAfter: 'p1' },
  );

  it('lists every pending approval of the thread and focuses a card', async () => {
    const card = document.body.appendChild(document.createElement('button'));
    card.id = approvalDomId('p1');
    const { send, last, notices } = setup({ listApprovals });
    await send('/approvals');
    expect(listApprovals).toHaveBeenCalledWith({
      threadId: 't1',
      status: 'pending',
      after: undefined,
    });
    expect(last().items?.map((item) => item.detail)).toEqual(['@ada, spend', '@bob, spend']);
    last().items?.[0]?.run?.();
    expect(card).toHaveFocus();
    last().items?.[1]?.run?.();
    expect(notices.at(-1)?.title).toBe('That approval card is not on screen');
  });

  it('keeps to the named room member', async () => {
    const { send, last } = setup({ listApprovals }, [ADA, BOB]);
    await send('/approvals @bob');
    expect(last().items?.map((item) => item.label)).toEqual(['mail.send on p2']);
    await send('/approvals');
    expect(last().items).toHaveLength(2);
  });
});

describe('/brain', () => {
  const brain = {
    getAgentMode: jest.fn().mockResolvedValue({ agent_id: ADA.id, mode: 'shadow' }),
    setAgentMode: jest.fn().mockResolvedValue({ agent_id: ADA.id, mode: 'on' }),
  };

  it('shows and sets the mode', async () => {
    const { send, last } = setup({ brain });
    await send('/brain');
    expect(last().title).toBe('Brain mode of @ada is shadow');
    await send('/brain ON');
    expect(brain.setAgentMode).toHaveBeenCalledWith(ADA.id, 'on');
    expect(last().title).toBe('Brain mode of @ada set to on');
  });

  it('refuses another word and reports a failed save', async () => {
    brain.setAgentMode.mockClear().mockRejectedValue(new Error('down'));
    const { send, last } = setup({ brain });
    await send('/brain maybe');
    expect(brain.setAgentMode).not.toHaveBeenCalled();
    await send('/brain off');
    expect(last()).toMatchObject({ title: 'Could not save the brain mode', tone: 'error' });
  });
});
