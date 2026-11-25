import type { IncomingHttpHeaders } from 'node:http';
import type { ChannelKind, ChannelOrigin, NotifyItem } from '@magnet/runtime-contracts';

/** An approval prompt as an adapter renders it: `webLink` is built by the gateway, never received. */
export type RenderApproval = Omit<NonNullable<NotifyItem['approval']>, 'webOnly'> & {
  webLink?: string;
};

/** A notify item as an adapter renders it. */
export type RenderItem = Omit<NotifyItem, 'approval'> & { approval?: RenderApproval };

/** The parts of an HTTP request adapters may inspect. */
export interface WebhookRequest {
  method?: string;
  url?: string;
  headers: IncomingHttpHeaders;
}

/** Opaque, adapter-specific outbound payload produced by `render`. */
export type RenderedMessage = unknown;

/** Fields shared by everything parsed from a verified webhook. */
export interface InboundBase {
  /** Channel kind the event arrived on. */
  kind: ChannelKind;
  externalUserId: string;
  /** Key identifying the conversation, used to map it to a thread. */
  conversationKey: string;
  /** Reference used to reply into the same conversation. */
  conversationRef: string;
}

/** A user text message. */
export interface InboundMessage extends InboundBase {
  type: 'message';
  text: string;
  display: string;
  /** Proactive destination recorded when the user links this identity. */
  address: string;
}

/** An approve/reject decision from a button or command. */
export interface ApprovalAction extends InboundBase {
  type: 'approval';
  approve: boolean;
  code: string;
  approvalId?: string;
}

/** A provider handshake the webhook must answer with `body`. */
export interface ChallengeResponse {
  type: 'challenge';
  body: unknown;
}

/** Result of parsing a webhook; null means nothing to do. */
export type ParsedWebhook = InboundMessage | ApprovalAction | ChallengeResponse | null;

/** Error from a provider send; `status` is the provider's HTTP status. */
export class ProviderError extends Error {
  constructor(readonly status: number) {
    super(`provider responded ${String(status)}`);
  }
}

/** Thrown by `verify` to reject a webhook with a specific HTTP status (e.g. 429). */
export class WebhookRejected extends Error {
  constructor(readonly status: number) {
    super(`webhook rejected ${String(status)}`);
  }
}

/** One messaging channel. */
export interface ChannelAdapter {
  readonly kind: ChannelKind;
  /** Authenticate the request; false (or a throw) yields 401. */
  verify(req: WebhookRequest, rawBody: Buffer): Promise<boolean> | boolean;
  parse(req: WebhookRequest, rawBody: Buffer): Promise<ParsedWebhook> | ParsedWebhook;
  /** Render notification items into one outbound message. */
  render(items: readonly RenderItem[]): RenderedMessage;
  /** Deliver a rendered message; throws {@link ProviderError} on provider HTTP errors. */
  send(destination: ChannelOrigin, rendered: RenderedMessage): Promise<void>;
}

/** Enabled adapters by channel kind. */
export type AdapterMap = Partial<Record<ChannelKind, ChannelAdapter>>;
