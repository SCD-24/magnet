import { MagnetMark } from '../chat/Wordmark';
import { useProviderGate } from './providerGate';

const HEADING_ID = 'provider-setup-heading';
const TITLE = 'Connect a model provider';

export interface ProviderSetupCardProps {
  onConnect: () => void;
}

export function ProviderSetupCard({ onConnect }: ProviderSetupCardProps) {
  return (
    <section className="welcome" aria-labelledby={HEADING_ID}>
      <MagnetMark />
      <h2 id={HEADING_ID} className="welcome-title">
        {TITLE}
      </h2>
      <p className="welcome-lead">Connect a model provider to start using your agents.</p>
      <div className="welcome-actions">
        <button type="button" className="button button-primary" onClick={onConnect}>
          {TITLE}
        </button>
      </div>
    </section>
  );
}

export function ProviderGateNotice() {
  const gate = useProviderGate();
  if (!gate) return null;
  return (
    <div className="provider-gate-notice" role="status">
      <p>Connect a model provider to send messages.</p>
      <button type="button" className="button button-sm" onClick={gate.onConnect}>
        {TITLE}
      </button>
    </div>
  );
}
