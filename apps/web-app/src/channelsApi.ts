import { send, withQuery, type ApiConfig } from './api';
import type {
  ChannelIdentitiesPage,
  ChannelIdentity,
  ChannelLinkPreview,
  ChannelsApi,
  NotificationPrefs,
} from './channelTypes';

type Ok = { ok: boolean };

function identityUrl(base: string, id: string): string {
  return `${base}/channel-identities/${encodeURIComponent(id)}`;
}

function prefsUrl(base: string, agentId: string): string {
  return `${base}/agents/${encodeURIComponent(agentId)}/notification-prefs`;
}

/**
 * Creates the channel-identity and notification-preference calls.
 * @param config - base URLs and token getter.
 * @returns the channels part of the API client.
 */
export function channelsApi(config: ApiConfig): ChannelsApi {
  const base = `${config.apiUrl}/v1`;
  const identity = (id: string): string => identityUrl(base, id);
  const prefs = (agentId: string): string => prefsUrl(base, agentId);
  return {
    listChannelIdentities: (opts = {}) => {
      return send<ChannelIdentitiesPage>(config, withQuery(`${base}/channel-identities`, opts));
    },
    previewChannelLink: (code) => {
      return send<ChannelLinkPreview>(config, `${base}/channel-links/preview`, { code });
    },
    confirmChannelLink: (code) => {
      const url = `${base}/channel-links/confirm`;
      return send<{ identity: ChannelIdentity | null }>(config, url, { code });
    },
    unlinkChannelIdentity: (id) => send<Ok>(config, identity(id), undefined, 'DELETE'),
    setDefaultChannelIdentity: (id) => send<Ok>(config, `${identity(id)}/default`, {}, 'POST'),
    getNotificationPrefs: (agentId) => send<NotificationPrefs>(config, prefs(agentId)),
    putNotificationPrefs: (agentId, body) => {
      return send<NotificationPrefs>(config, prefs(agentId), body, 'PUT');
    },
  };
}
