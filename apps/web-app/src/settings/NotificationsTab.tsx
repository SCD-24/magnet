import type { Agent, Api } from '../api';
import { PrefsSection } from './PrefsSection';

/** Props of NotificationsTab. */
export interface NotificationsTabProps {
  api: Api;
  agents: Agent[];
  onUnauthorized: () => void;
}

/**
 * Notifications tab: a note about where settings are going, then per-agent preferences.
 * @param props - backend, agents and unauthorized handler.
 * @returns the tab contents.
 */
export function NotificationsTab({ api, agents, onUnauthorized }: NotificationsTabProps) {
  return (
    <>
      <p className="settings-help">
        Notification settings are per agent. They are moving to each agent&apos;s details panel;
        until then, set them here.
      </p>
      <PrefsSection {...{ api, agents, onUnauthorized }} />
    </>
  );
}
