import type { IncomingHttpHeaders } from 'node:http';
import type { ChannelKind, ChannelOrigin, NotifyItem } from '@magnet/runtime-contracts';

export type RenderApproval = Omit<NonNullable<NotifyItem['approval']>, 'webOnly'> & {
  webLink?: string;
};

export type RenderItem = Omit<NotifyItem, 'approval'> & { approval?: RenderApproval };

export interface WebhookRequest {
  method?: string;
  url?: string;
  headers: IncomingHttpHeaders;
}

export type RenderedMessage = unknown;

export interface InboundBase {
  kind: ChannelKind;
  externalUserId: string;
  conversationKey: string;
  conversationRef: string;
}

export interface InboundMessage extends InboundBase {
  type: 'message';
  text: string;
  display: string;
  address: string;
}

export interface ApprovalAction extends InboundBase {
  type: 'approval';
  approve: boolean;
  code: string;
  approvalId?: string;
}

export interface ChallengeResponse {
  type: 'challenge';
  body: unknown;
}

export type ParsedWebhook = InboundMessage | ApprovalAction | ChallengeResponse | null;

export class ProviderError extends Error {
  constructor(readonly status: number) {
    super(`provider responded ${String(status)}`);
  }
}

export class WebhookRejected extends Error {
  constructor(readonly status: number) {
    super(`webhook rejected ${String(status)}`);
  }
}

export interface ChannelAdapter {
  readonly kind: ChannelKind;
  verify(req: WebhookRequest, rawBody: Buffer): Promise<boolean> | boolean;
  parse(req: WebhookRequest, rawBody: Buffer): Promise<ParsedWebhook> | ParsedWebhook;
  render(items: readonly RenderItem[]): RenderedMessage;
  send(destination: ChannelOrigin, rendered: RenderedMessage): Promise<void>;
}

export type AdapterMap = Partial<Record<ChannelKind, ChannelAdapter>>;
