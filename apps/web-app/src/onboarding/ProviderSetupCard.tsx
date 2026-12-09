import { MagnetMark } from '../chat/Wordmark';
import { useProviderGate } from './providerGate';

const HEADING_ID = 'provider-setup-heading';
const TITLE = 'Connect a model provider';

/** Props of ProviderSetupCard. */
export interface ProviderSetupCardProps {
  /** Opens the place where a model provider is connected. */
  onConnect: () => void;
}

/**
 * Setup card shown in an empty thread while no model provider is connected.
 * @param props - the connect callback.
 * @returns the setup card.
 */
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

/**
 * Short notice above the composer of a thread with history while no model provider is connected.
 * @returns the notice, or nothing outside the provider gate.
 */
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
