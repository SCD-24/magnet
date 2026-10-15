import type { ChannelKind } from '../api';

const KIND_LABELS: Record<ChannelKind, string> = {
  slack: 'Slack',
  teams: 'Microsoft Teams',
  email: 'Email',
  sms: 'SMS',
};

/**
 * Human name of a channel kind.
 * @param kind - the channel kind.
 * @returns text for the UI.
 */
export function kindLabel(kind: ChannelKind): string {
  return KIND_LABELS[kind];
}
