import { MagnetMark } from '../chat/Wordmark';

const HEADING_ID = 'welcome-heading';

/** Props of WelcomePanel. */
export interface WelcomePanelProps {
  /** Opens the New agent modal. */
  onCreate: () => void;
}

/**
 * First-run welcome shown to an account that has no agents yet.
 * @param props - callback that opens the New agent modal.
 * @returns the welcome panel.
 */
export function WelcomePanel({ onCreate }: WelcomePanelProps) {
  return (
    <section className="welcome" aria-labelledby={HEADING_ID}>
      <MagnetMark />
      <h2 id={HEADING_ID} className="welcome-title">
        Welcome to Magnet
      </h2>
      <p className="welcome-lead">
        Agents do the work for you. Create your first one to start a conversation.
      </p>
      <button type="button" className="button button-primary" onClick={onCreate}>
        Create your first agent
      </button>
    </section>
  );
}
