import { useState } from 'react';
import { MagnetMark } from '../chat/Wordmark';
import { CreateAgentDialog } from './CreateAgentDialog';

const HEADING_ID = 'welcome-heading';

/** Props of WelcomePanel. */
export interface WelcomePanelProps {
  /** Reloads the agents so a freshly created one shows up. */
  onCheck: () => Promise<void>;
}

/**
 * First-run welcome shown to an account that has no agents yet.
 * @param props - agent reload callback.
 * @returns the welcome panel and, when opened, the setup dialog.
 */
export function WelcomePanel({ onCheck }: WelcomePanelProps) {
  const [open, setOpen] = useState(false);
  return (
    <section className="welcome" aria-labelledby={HEADING_ID}>
      <MagnetMark />
      <h2 id={HEADING_ID} className="welcome-title">
        Welcome to Magnet
      </h2>
      <p className="welcome-lead">
        Agents do the work for you. Create your first one to start a conversation.
      </p>
      <button type="button" className="button button-primary" onClick={() => setOpen(true)}>
        Create your first agent
      </button>
      {open && <CreateAgentDialog onClose={() => setOpen(false)} onCheck={onCheck} />}
    </section>
  );
}
