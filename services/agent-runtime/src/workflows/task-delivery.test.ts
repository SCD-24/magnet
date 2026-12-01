import { beforeEach, describe, expect, it, vi } from 'vitest';

/*
 * The archive check of approval prompts and blocker notices, without a Temporal server: the
 * workflow SDK is replaced by a stub whose activities are `acts`.
 */
const acts = vi.hoisted(() => ({
  threadArchived: vi.fn(),
  deliverNotify: vi.fn(),
  enqueueDigest: vi.fn(),
  loadApprovalPrompts: vi.fn(),
}));
const sdk = vi.hoisted(() => ({ patches: new Set<string>(), warn: vi.fn() }));

vi.mock('@temporalio/workflow', () => ({
  proxyActivities: () => acts,
  patched: (id: string) => sdk.patches.has(id),
  log: { warn: sdk.warn },
}));

const { deliverApprovals, deliverBlocker } = await import('./task-delivery.js');

const input = {
  ...{ taskId: 'T', userId: 'U', ownerAgentId: 'A', threadId: 'TH' },
  ...{ sourceEventId: 'E', mode: 'normal' as const, userText: 'hello' },
  channel: { kind: 'slack' as const, conversationRef: 'C1', externalUserId: 'X1' },
};

const PATCHES = [
  'channel-delivery-v1',
  'channel-delivery-archive-v1',
  'channel-delivery-blocker-archive-open-v1',
];

describe('blocker and approval delivery for an archived thread', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    sdk.patches = new Set(PATCHES);
    acts.deliverNotify.mockResolvedValue({ delivered: true });
    acts.loadApprovalPrompts.mockResolvedValue([
      { approvalId: 'AP', riskClass: 'read', summary: 'do it', expiresAt: 'x', code: '1' },
    ]);
  });

  it('sends the blocker notice of a live thread', async () => {
    acts.threadArchived.mockResolvedValue(false);
    await deliverBlocker(input);
    expect(acts.deliverNotify).toHaveBeenCalledTimes(1);
  });

  it('sends no blocker notice for an archived thread', async () => {
    acts.threadArchived.mockResolvedValue(true);
    await deliverBlocker(input);
    expect(acts.deliverNotify).not.toHaveBeenCalled();
  });

  it('sends the blocker notice when the archive check fails (not known archived)', async () => {
    acts.threadArchived.mockRejectedValue(new Error('db down'));
    await deliverBlocker(input);
    expect(acts.deliverNotify).toHaveBeenCalledTimes(1);
    expect(sdk.warn).toHaveBeenCalledWith(
      'delivery.archive_check_failed',
      expect.objectContaining({ label: 'blocker' }),
    );
  });

  it('keeps the old outcome (nothing sent) for a workflow that started before this patch', async () => {
    sdk.patches.delete('channel-delivery-blocker-archive-open-v1');
    acts.threadArchived.mockRejectedValue(new Error('db down'));
    await deliverBlocker(input);
    expect(acts.deliverNotify).not.toHaveBeenCalled();
  });

  it('still sends no approval prompt when the archive check fails', async () => {
    acts.threadArchived.mockRejectedValue(new Error('db down'));
    await deliverApprovals(input, ['AP']);
    expect(acts.deliverNotify).not.toHaveBeenCalled();
  });
});
