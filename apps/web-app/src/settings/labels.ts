import type { ChannelKind } from '../api';

const KIND_LABELS: Record<ChannelKind, string> = {
  slack: 'Slack',
  teams: 'Microsoft Teams',
  email: 'Email',
  sms: 'SMS',
};

export function kindLabel(kind: ChannelKind): string {
  return KIND_LABELS[kind];
}
