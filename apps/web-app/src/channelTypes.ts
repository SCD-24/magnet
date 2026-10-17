/** Linked-channel and notification preference types. */

/** Kind of a linked chat channel. */
export type ChannelKind = 'slack' | 'teams' | 'email' | 'sms';

/** Channel identity as returned by GET /v1/channel-identities. */
export interface ChannelIdentity {
  id: string;
  kind: ChannelKind;
  display: string;
  address: string;
  isDefaultNotify: boolean;
  createdAt: string | null;
}

/** Page of channel identities. */
export interface ChannelIdentitiesPage {
  identities: ChannelIdentity[];
  nextPageToken: string | null;
}

/** Paging options of GET /v1/channel-identities. */
export interface ChannelIdentitiesQuery {
  pageToken?: string;
  pageSize?: number;
}

/** What a link code points at, before it is confirmed. */
export interface ChannelLinkPreview {
  kind: ChannelKind;
  display: string;
  address: string;
}

/** Per-agent notification preferences; minutes are since local midnight. */
export interface NotificationPrefs {
  quietStartMin: number | null;
  quietEndMin: number | null;
  timezone: string;
  batchWindowSecs: number;
}

/** Channel linking and notification preference calls. */
export interface ChannelsApi {
  listChannelIdentities(opts?: ChannelIdentitiesQuery): Promise<ChannelIdentitiesPage>;
  previewChannelLink(code: string): Promise<ChannelLinkPreview>;
  confirmChannelLink(code: string): Promise<{ identity: ChannelIdentity | null }>;
  unlinkChannelIdentity(id: string): Promise<{ ok: boolean }>;
  setDefaultChannelIdentity(id: string): Promise<{ ok: boolean }>;
  getNotificationPrefs(agentId: string): Promise<NotificationPrefs>;
  putNotificationPrefs(agentId: string, prefs: NotificationPrefs): Promise<NotificationPrefs>;
}
