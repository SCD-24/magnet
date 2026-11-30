import { Code, ConnectError } from '@connectrpc/connect';
import { MAX_TEXT_LENGTH } from '@magnet/runtime-contracts';
import type { Logger } from '@magnet/service-kit';
import type { ApprovalAction, ChannelAdapter, InboundMessage } from './adapters/types.js';
import { TtlSet } from './adapters/ttl-set.js';
import type { Clients } from './clients.js';
import type { InboundHandler } from './server.js';

const MS_PER_MINUTE = 60_000;
const NOTICE_TTL_MINUTES = 60;
const NOTICE_TTL_MS = NOTICE_TTL_MINUTES * MS_PER_MINUTE;
const MAX_NOTICES = 10_000;
const LINK_COMMAND = 'link';

/** Dependencies of the inbound pipeline. */
export interface InboundDeps {
  clients: Clients;
  logger: Logger;
  webAppUrl?: string;
  now?: () => number;
}

const NOT_LINKED =
  'This account is not linked yet. Reply "link" to get a code, then enter it in the Web App under Settings → Channels.';
const ERROR_REPLIES: Record<string, string> = {
  approval_not_found: 'That approval was not found.',
  approval_not_pending: 'That approval is no longer pending.',
  action_hash_mismatch: 'That approval is no longer pending.',
  too_many_attempts: 'Too many attempts. Please try again later.',
};
const GENERIC_ERROR =
  'Something went wrong applying that decision. Please try again later or use the Web App.';

type Event = InboundMessage | ApprovalAction;

function failureReply(deps: InboundDeps): string {
  const base = "Couldn't process that right now — please try again or use the Web App";
  return deps.webAppUrl === undefined ? `${base}.` : `${base}: ${deps.webAppUrl}`;
}

function origin(event: Event): {
  kind: Event['kind'];
  conversationRef: string;
  externalUserId: string;
} {
  return {
    kind: event.kind,
    conversationRef: event.conversationRef,
    externalUserId: event.externalUserId,
  };
}

function reply(adapter: ChannelAdapter, event: Event, text: string): Promise<void> {
  return adapter.send(origin(event), adapter.render([{ kind: 'reply', text }]));
}

function webLinkFor(deps: InboundDeps, approvalId: string | undefined): string | undefined {
  if (deps.webAppUrl === undefined || approvalId === undefined) return undefined;
  return `${deps.webAppUrl}/?approval=${approvalId}`;
}

function guardErrorReply(
  deps: InboundDeps,
  err: unknown,
  approvalId: string | undefined,
): string | undefined {
  if (!(err instanceof ConnectError)) return undefined;
  const root = deps.webAppUrl === undefined ? '' : `: ${deps.webAppUrl}`;
  if (err.code === Code.PermissionDenied) {
    const link = webLinkFor(deps, approvalId);
    return link
      ? `Approve this in the Web App: ${link}`
      : `Please approve this in the Web App${root || '.'}`;
  }
  if (err.code === Code.FailedPrecondition && err.rawMessage === 'ambiguous_code') {
    return `That code matches more than one request — please decide in the Web App${root}`;
  }
  return Object.hasOwn(ERROR_REPLIES, err.rawMessage)
    ? ERROR_REPLIES[err.rawMessage]
    : GENERIC_ERROR;
}

async function handleApproval(
  deps: InboundDeps,
  adapter: ChannelAdapter,
  event: ApprovalAction,
  userId: string,
): Promise<void> {
  try {
    const { guard } = deps.clients;
    if (guard === undefined) throw new Error('guard not configured');
    const res = await guard.decideChannelApproval({
      userId,
      channelKind: event.kind,
      approvalCode: event.code,
      approve: event.approve,
      approvalId: event.approvalId,
    });
    await reply(adapter, event, res.approved ? 'Approved.' : 'Rejected.');
  } catch (err) {
    await replyApprovalError(deps, adapter, event, userId, err);
  }
}

async function replyApprovalError(
  deps: InboundDeps,
  adapter: ChannelAdapter,
  event: ApprovalAction,
  userId: string,
  err: unknown,
): Promise<void> {
  const text = guardErrorReply(deps, err, event.approvalId) ?? failureReply(deps);
  deps.logger.warn(
    { event: 'approval.rejected', channel: event.kind, userId, approvalId: event.approvalId },
    'approval not applied',
  );
  await reply(adapter, event, text);
}

type Sender = Awaited<ReturnType<NonNullable<Clients['links']>['resolveChannelSender']>>;

/**
 * Resolve the sender; on failure log ids only and, for approvals, send a generic reply.
 * @returns the resolution, or undefined when it failed.
 */
async function resolveSender(
  deps: InboundDeps,
  adapter: ChannelAdapter,
  event: Event,
): Promise<Sender | undefined> {
  try {
    const { links } = deps.clients;
    if (links === undefined) throw new Error('registry not configured');
    return await links.resolveChannelSender({
      kind: event.kind,
      externalUserId: event.externalUserId,
      conversationKey: event.conversationKey,
    });
  } catch {
    deps.logger.warn(
      { event: 'sender.resolve_failed', channel: event.kind, type: event.type },
      'sender resolution failed',
    );
    if (event.type === 'approval') await reply(adapter, event, failureReply(deps));
    return undefined;
  }
}

function tooLongReply(length: number): string {
  const limit = MAX_TEXT_LENGTH.toLocaleString('en-US');
  return `That message is ${length.toLocaleString('en-US')} characters; the limit is ${limit}. Send it in parts, or attach it as a file in the Web App.`;
}

async function handleMessage(
  deps: InboundDeps,
  adapter: ChannelAdapter,
  event: InboundMessage,
  userId: string,
  threadId: string,
): Promise<void> {
  const { ingestion } = deps.clients;
  if (ingestion === undefined) throw new Error('ingestion not configured');
  const length = event.text.trim().length;
  if (length > MAX_TEXT_LENGTH) return reply(adapter, event, tooLongReply(length));
  await ingestion.postChannelMessage({
    userId,
    threadId,
    text: event.text,
    channel: origin(event),
  });
}

/**
 * Create the inbound pipeline: resolve the sender, then forward the message, answer a link request or apply an approval.
 * @param deps - downstream clients, logger and web app URL.
 * @returns the handler invoked after the provider has been acked.
 */
export function createInboundHandler(deps: InboundDeps): InboundHandler {
  const now = deps.now ?? Date.now;
  const noticed = new TtlSet(NOTICE_TTL_MS, MAX_NOTICES, now);
  const unlinked = async (adapter: ChannelAdapter, event: Event): Promise<void> => {
    if (event.type === 'message' && event.text.trim().toLowerCase() === LINK_COMMAND) {
      await sendLinkCode(deps, adapter, event);
    } else if (noticed.add(`${event.kind}:${event.conversationKey}`)) {
      await reply(adapter, event, NOT_LINKED);
    }
  };
  return async (adapter, event) => {
    const sender = await resolveSender(deps, adapter, event);
    if (sender === undefined) return;
    if (!sender.linked) return unlinked(adapter, event);
    if (event.type === 'approval') return handleApproval(deps, adapter, event, sender.userId);
    return handleMessage(deps, adapter, event, sender.userId, sender.threadId);
  };
}

async function sendLinkCode(
  deps: InboundDeps,
  adapter: ChannelAdapter,
  event: InboundMessage,
): Promise<void> {
  const { links } = deps.clients;
  if (links === undefined) return;
  try {
    const { code } = await links.createLinkCode({
      kind: event.kind,
      externalUserId: event.externalUserId,
      display: event.display,
      address: event.address,
    });
    await reply(
      adapter,
      event,
      `Your link code is ${code}. Enter it in the Web App under Settings → Channels within 10 minutes.`,
    );
  } catch (err) {
    if (!(err instanceof ConnectError) || err.code !== Code.ResourceExhausted) throw err;
    await reply(adapter, event, 'Too many link codes requested. Please try again later.');
  }
}
