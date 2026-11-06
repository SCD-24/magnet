import type { MouseEvent } from 'react';
import { useSettingsOpener } from '../settingsOpener';
import { useGate } from './GateContext';

const LABEL = 'Skip all approvals is on';
const AGENT_LABEL = 'This agent skips approvals';
/** `/settings#skip-all` opens the Account tab, where the section lives while the gate enforces. */
const SETTING_HREF = '/settings#skip-all';

/**
 * Shown in every chat while skip-all is on, above the scrolling list so it stays in view. In the
 * chat of an agent whose own skip-all is on, a second banner says so.
 * @param props - the agent the chat is with; none in a room.
 * @returns the banners, or nothing.
 */
export function SkipAllBanner({ agentId }: { agentId?: string }) {
  return (
    <>
      <UserSkipAllBanner />
      <AgentSkipAllBanner agentId={agentId} />
    </>
  );
}

function UserSkipAllBanner() {
  const { status } = useGate();
  const open = useSettingsOpener();
  if (status.mode !== 'enforce' || !status.skipAll) return null;
  const onClick = (event: MouseEvent): void => {
    if (!open) return;
    event.preventDefault();
    open({ tab: 'account', row: 'skip-all' });
  };
  return (
    <section className="gate-banner" aria-label={LABEL}>
      <p>
        Approvals are skipped for outside sites. Some actions still ask.{' '}
        <a href={SETTING_HREF} onClick={onClick}>
          Change this setting
        </a>
      </p>
    </section>
  );
}

/** The switch lives in the agent panel, which the thread cannot open, so there is no link. */
function AgentSkipAllBanner({ agentId }: { agentId?: string }) {
  const { status } = useGate();
  if (status.mode !== 'enforce' || !agentId || !status.skipAllAgentIds.includes(agentId)) {
    return null;
  }
  return (
    <section className="gate-banner" aria-label={AGENT_LABEL}>
      <p>This agent skips approvals, including after reading outside content.</p>
    </section>
  );
}
