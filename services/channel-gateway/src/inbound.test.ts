import { Code, ConnectError } from '@connectrpc/connect';
import { MAX_TEXT_LENGTH } from '@magnet/runtime-contracts';
import { describe, expect, it, vi } from 'vitest';
import type { ApprovalAction, ChannelAdapter, InboundMessage } from './adapters/types.js';
import type { Clients } from './clients.js';
import { createInboundHandler } from './inbound.js';

const TWO_HOURS_MS = 7_200_000;
const logger = { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() };
const send = vi.fn(() => Promise.resolve());
const adapter = {
  kind: 'sms',
  render: (items: unknown) => items,
  send,
} as unknown as ChannelAdapter;
const base = {
  kind: 'sms' as const,
  externalUserId: '+1555',
  conversationKey: 'k',
  conversationRef: '+1555',
};
const message = (text: string): InboundMessage => ({
  type: 'message',
  ...base,
  text,
  display: 'd',
  address: '+1555',
});
const approval: ApprovalAction = {
  type: 'approval',
  ...base,
  approve: true,
  code: 'c1',
  approvalId: 'A1',
};

function setup(linked: boolean) {
  const clients = {
    links: {
      resolveChannelSender: vi.fn(() =>
        Promise.resolve({ linked, userId: 'U', identityId: 'I', threadId: 'T' }),
      ),
      createLinkCode: vi.fn(() => Promise.resolve({ code: 'ABC123' })),
    },
    guard: {
      decideChannelApproval: vi.fn(() => Promise.resolve({ approvalId: 'A1', approved: true })),
    },
    ingestion: { postChannelMessage: vi.fn(() => Promise.resolve()) },
  };
  const handler = createInboundHandler({
    clients: clients as unknown as Clients,
    logger: logger as never,
    webAppUrl: 'https://w',
  });
  return { clients, handler };
}

const replyText = (): string => JSON.stringify((send.mock.calls.at(-1) as unknown as unknown[])[1]);

describe('inbound', () => {
  it('does not forward unlinked text and notifies once', async () => {
    const { clients, handler } = setup(false);
    await handler(adapter, message('hello'));
    await handler(adapter, message('hello again'));
    expect(clients.ingestion.postChannelMessage).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('returns a link code for "link"', async () => {
    const { clients, handler } = setup(false);
    await handler(adapter, message(' Link '));
    expect(clients.links.createLinkCode).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'sms', address: '+1555' }),
    );
    expect(replyText()).toContain('ABC123');
  });

  it('forwards linked messages with the channel origin', async () => {
    const { clients, handler } = setup(true);
    await handler(adapter, message('do it'));
    expect(clients.ingestion.postChannelMessage).toHaveBeenCalledWith({
      userId: 'U',
      threadId: 'T',
      text: 'do it',
      channel: { kind: 'sms', conversationRef: '+1555', externalUserId: '+1555' },
    });
  });

  it('posts text of exactly the limit after trimming', async () => {
    const { clients, handler } = setup(true);
    send.mockClear();
    await handler(adapter, message(` ${'x'.repeat(MAX_TEXT_LENGTH)} `));
    expect(clients.ingestion.postChannelMessage).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  });

  it('replies in the same conversation instead of posting text over the limit', async () => {
    const { clients, handler } = setup(true);
    send.mockClear();
    await handler(adapter, message(`  ${'x'.repeat(MAX_TEXT_LENGTH + 1)}  `));
    expect(clients.ingestion.postChannelMessage).not.toHaveBeenCalled();
    expect((send.mock.calls.at(-1) as unknown as unknown[])[0]).toEqual({
      kind: 'sms',
      conversationRef: '+1555',
      externalUserId: '+1555',
    });
    expect(replyText()).toContain(
      'That message is 8,001 characters; the limit is 8,000. Send it in parts, or attach it as a file in the Web App.',
    );
  });

  it('maps guard outcomes for approvals', async () => {
    const { clients, handler } = setup(true);
    await handler(adapter, approval);
    expect(replyText()).toContain('Approved');
    const denied = (code: Code, msg: string) =>
      clients.guard.decideChannelApproval.mockRejectedValueOnce(new ConnectError(msg, code));
    denied(Code.PermissionDenied, 'channel_risk_too_high');
    await handler(adapter, approval);
    expect(replyText()).toContain('https://w/?approval=A1');
    denied(Code.NotFound, 'approval_not_found');
    await handler(adapter, approval);
    expect(replyText()).toContain('not found');
    denied(Code.ResourceExhausted, 'too_many_attempts');
    await handler(adapter, approval);
    expect(replyText()).toContain('try again later');
  });

  it('links the Web App root without an approval id, and handles ambiguous / unknown guard errors', async () => {
    const { clients, handler } = setup(true);
    const noId: ApprovalAction = { ...approval, approvalId: undefined };
    const fail = (code: Code, msg: string) =>
      clients.guard.decideChannelApproval.mockRejectedValueOnce(new ConnectError(msg, code));
    fail(Code.PermissionDenied, 'channel_risk_too_high');
    await handler(adapter, noId);
    expect(replyText()).toContain('https://w');
    fail(Code.FailedPrecondition, 'ambiguous_code');
    await handler(adapter, approval);
    expect(replyText()).toContain('more than one request');
    expect(replyText()).toContain('https://w');
    fail(Code.Internal, 'boom');
    await handler(adapter, approval);
    expect(replyText()).toContain('Something went wrong');
  });

  it('sends a generic reply on non-Connect errors and when guard is missing', async () => {
    const { clients, handler } = setup(true);
    clients.guard.decideChannelApproval.mockRejectedValueOnce(new Error('boom'));
    await handler(adapter, approval);
    expect(replyText()).toContain('Couldn');
    expect(replyText()).toContain('https://w');
    const bare = { links: clients.links };
    const noGuard = createInboundHandler({
      clients: bare as unknown as Clients,
      logger: logger as never,
    });
    await noGuard(adapter, approval);
    expect(replyText()).toContain('use the Web App');
  });

  it('replies generically when sender resolution fails for an approval, without logging the error', async () => {
    const { clients, handler } = setup(true);
    clients.links.resolveChannelSender.mockRejectedValueOnce(new Error('secret detail'));
    send.mockClear();
    logger.warn.mockClear();
    await handler(adapter, approval);
    expect(replyText()).toContain('Couldn');
    expect(clients.guard.decideChannelApproval).not.toHaveBeenCalled();
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('secret detail');
    clients.links.resolveChannelSender.mockRejectedValueOnce(new Error('x'));
    send.mockClear();
    await handler(adapter, message('hi'));
    expect(send).not.toHaveBeenCalled();
    expect(clients.ingestion.postChannelMessage).not.toHaveBeenCalled();
  });

  it('re-notifies an unlinked conversation after the notice TTL', async () => {
    let t = 0;
    const clients = {
      links: { resolveChannelSender: vi.fn(() => Promise.resolve({ linked: false })) },
    };
    const handler = createInboundHandler({
      clients: clients as unknown as Clients,
      logger: logger as never,
      now: () => t,
    });
    send.mockClear();
    await handler(adapter, message('a'));
    await handler(adapter, message('b'));
    expect(send).toHaveBeenCalledTimes(1);
    t = TWO_HOURS_MS;
    await handler(adapter, message('c'));
    expect(send).toHaveBeenCalledTimes(2);
  });
});
