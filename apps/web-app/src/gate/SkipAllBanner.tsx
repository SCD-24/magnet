import type { MouseEvent } from 'react';
import { useSettingsOpener } from '../settingsOpener';
import { useGate } from './GateContext';
import { ACCOUNT_DISMISSAL_KEY, agentDismissalKey, useBannerDismissal } from './useBannerDismissal';

const LABEL = 'Skip all approvals is on';
const AGENT_LABEL = 'This agent skips approvals';
const SETTING_HREF = '/settings#skip-all';
const DISMISS_LABEL = 'Dismiss';

function DismissButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      className="gate-banner-dismiss"
      aria-label={DISMISS_LABEL}
      onClick={onClick}
    >
      <span aria-hidden="true">×</span>
    </button>
  );
}

export function SkipAllBanner({ agentId }: { agentId?: string }) {
  return (
    <>
      <UserSkipAllBanner />
      <AgentSkipAllBanner agentId={agentId} />
    </>
  );
}

function UserSkipAllBanner() {
  const { status, loaded } = useGate();
  const open = useSettingsOpener();
  const [dismissed, dismiss] = useBannerDismissal(ACCOUNT_DISMISSAL_KEY, loaded && !status.skipAll);
  if (dismissed || status.mode !== 'enforce' || !status.skipAll) return null;
  const onClick = (event: MouseEvent): void => {
    if (!open) return;
    event.preventDefault();
    open({ tab: 'account', row: 'skip-all' });
  };
  return (
    <section className="gate-banner" aria-label={LABEL}>
      <p>
        Skip all approvals is on. Agents act without asking.{' '}
        <a href={SETTING_HREF} onClick={onClick}>
          Change this setting
        </a>
      </p>
      <DismissButton onClick={dismiss} />
    </section>
  );
}

function AgentSkipAllBanner({ agentId }: { agentId?: string }) {
  const { status, loaded } = useGate();
  const agentOn = !!agentId && status.skipAllAgentIds.includes(agentId);
  const [dismissed, dismiss] = useBannerDismissal(
    agentId ? agentDismissalKey(agentId) : null,
    loaded && !!agentId && !agentOn,
  );
  if (dismissed || status.mode !== 'enforce' || !agentOn) return null;
  return (
    <section className="gate-banner" aria-label={AGENT_LABEL}>
      <p>This agent skips all approvals.</p>
      <DismissButton onClick={dismiss} />
    </section>
  );
}
