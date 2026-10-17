import { useEffect, useRef, useState } from 'react';
import { MagnetMark } from '../chat/Wordmark';

const HEADING_ID = 'welcome-heading';

/** Props of WelcomePanel. */
export interface WelcomePanelProps {
  /** Opens the New agent modal. */
  onCreate: () => void;
  /** True when Magnet could not create the first agent automatically. */
  setupFailed?: boolean;
  /** Retries the automatic setup; resolves once the attempt is over. Needed with setupFailed. */
  onRetry?: () => Promise<void>;
}

/** Runs `onRetry`, tracking whether the attempt is still in flight. */
function useRetrying(onRetry?: () => Promise<void>) {
  const [retrying, setRetrying] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const retry = (): void => {
    if (!onRetry) return;
    setRetrying(true);
    void onRetry().finally(() => {
      if (mounted.current) setRetrying(false);
    });
  };
  return { retrying, retry };
}

const LEAD_FAILED =
  'We could not set up your first agent automatically. Try again, or create one yourself.';
const LEAD = 'Agents do the work for you. Create your first one to start a conversation.';

interface WelcomeActionsProps {
  canRetry: boolean;
  retrying: boolean;
  onRetry: () => void;
  onCreate: () => void;
}

function WelcomeActions({ canRetry, retrying, onRetry, onCreate }: WelcomeActionsProps) {
  return (
    <div className="welcome-actions">
      {canRetry && (
        <button
          type="button"
          className="button button-primary"
          onClick={onRetry}
          disabled={retrying}
        >
          Try again
        </button>
      )}
      <button
        type="button"
        className={canRetry ? 'button' : 'button button-primary'}
        onClick={onCreate}
        disabled={retrying}
      >
        Create your first agent
      </button>
    </div>
  );
}

/**
 * Welcome shown to an account that has no agents: normally never (the first agent is created for
 * the user), so it appears when that setup failed or the user removed every agent.
 * @param props - the create callback and the failed-setup retry.
 * @returns the welcome panel.
 */
export function WelcomePanel({ onCreate, setupFailed = false, onRetry }: WelcomePanelProps) {
  const { retrying, retry } = useRetrying(onRetry);
  const canRetry = setupFailed && onRetry !== undefined;
  return (
    <section className="welcome" aria-labelledby={HEADING_ID}>
      <MagnetMark />
      <h2 id={HEADING_ID} className="welcome-title">
        Welcome to Magnet
      </h2>
      <p className="welcome-lead">{setupFailed ? LEAD_FAILED : LEAD}</p>
      {setupFailed && (
        <p className="welcome-hint" role="status">
          {retrying ? 'Setting up your first agent…' : ''}
        </p>
      )}
      <WelcomeActions canRetry={canRetry} retrying={retrying} onRetry={retry} onCreate={onCreate} />
    </section>
  );
}
