import { Outcome } from '@magnet/guard-proto';
import { describe, expect, it } from 'vitest';
import type { MessageProposal } from './agent-message.js';
import {
  approvalIdFor,
  createGuardStub,
  messageCall,
  sendsThenReplies,
} from './agent-message-e2e-harness.js';

const proposal = (requestId: string): MessageProposal => ({ requestId }) as MessageProposal;

describe('e2e harness guard stub', () => {
  it('allows by default and counts calls', async () => {
    const guard = createGuardStub();
    expect(guard.callCount).toBe(0);
    expect((await guard.proposeAction(proposal('R1'))).outcome).toBe(Outcome.ALLOW);
    expect(guard.callCount).toBe(1);
  });

  it('asks until the approval is granted, then allows the same request', async () => {
    const guard = createGuardStub({ decide: () => 'ask' });
    const first = await guard.proposeAction(proposal('R2'));
    expect(first.outcome).toBe(Outcome.ASK);
    expect(first.approvalId).toBe(approvalIdFor('R2'));
    guard.approve(first.approvalId);
    expect((await guard.proposeAction(proposal('R2'))).outcome).toBe(Outcome.ALLOW);
    expect(guard.callCount).toBe(2);
  });

  it('scripts a step that sends then replies', async () => {
    const step = sendsThenReplies([messageCall('x', 'hi')]);
    const input = {} as Parameters<typeof step>[0];
    expect((await step(input)).kind).toBe('agent_messages');
    expect((await step({ ...input, resume: { messages: [], pending: [] } })).kind).toBe('replied');
  });
});
