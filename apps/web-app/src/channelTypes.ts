export type ChannelKind = 'slack' | 'teams' | 'email' | 'sms';

export interface ChannelIdentity {
  id: string;
  kind: ChannelKind;
  display: string;
  address: string;
  isDefaultNotify: boolean;
  createdAt: string | null;
}

export interface ChannelIdentitiesPage {
  identities: ChannelIdentity[];
  nextPageToken: string | null;
}

export interface ChannelIdentitiesQuery {
  pageToken?: string;
  pageSize?: number;
}

export interface ChannelLinkPreview {
  kind: ChannelKind;
  display: string;
  address: string;
}

export interface NotificationPrefs {
  quietStartMin: number | null;
  quietEndMin: number | null;
  timezone: string;
  batchWindowSecs: number;
}

export interface ChannelsApi {
  listChannelIdentities(opts?: ChannelIdentitiesQuery): Promise<ChannelIdentitiesPage>;
  previewChannelLink(code: string): Promise<ChannelLinkPreview>;
  confirmChannelLink(code: string): Promise<{ identity: ChannelIdentity | null }>;
  unlinkChannelIdentity(id: string): Promise<{ ok: boolean }>;
  setDefaultChannelIdentity(id: string): Promise<{ ok: boolean }>;
  getNotificationPrefs(agentId: string): Promise<NotificationPrefs>;
  putNotificationPrefs(agentId: string, prefs: NotificationPrefs): Promise<NotificationPrefs>;
}
