import { useEffect, useRef, useState } from 'react';
import { ApiError } from '../api';
import { ProposalCard, type Decision } from './ProposalCard';
import type { ProposalItem, ReviewApi } from './reviewApi';
import { REVIEW_CHANGED_EVENT } from './useReviewCount';

/** The line under the page title. */
export const REVIEW_INTRO =
  'Skills your agents drafted. Edit the text if you like, then accept or reject each one.';
/** The quiet empty state. */
export const NOTHING_TO_REVIEW = 'Nothing to review';
/** Shown when the proposals cannot be loaded. */
export const REVIEW_LOAD_FAILED = 'Could not load the proposals.';

/** Props of ReviewPage. */
export interface ReviewPageProps {
  api: ReviewApi;
  onUnauthorized: () => void;
  /** Opens a drafting agent's chat; without it agent names are plain text. */
  onOpenAgent?: (agentId: string) => void;
  /** Leaves the page; shown as a back button when given. */
  onBack?: () => void;
}

type Loaded =
  { phase: 'loading' } | { phase: 'error' } | { phase: 'ready'; proposals: ProposalItem[] };

function newestFirst(proposals: ProposalItem[]): ProposalItem[] {
  return [...proposals].sort((a, b) => b.created_at.localeCompare(a.created_at));
}

/** The pending proposals, newest first, with a retry and a way to drop a decided one. */
function useProposals(api: ReviewApi, onUnauthorized: () => void) {
  const [loaded, setLoaded] = useState<Loaded>({ phase: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const expired = useRef(onUnauthorized);
  expired.current = onUnauthorized;
  useEffect(() => {
    let live = true;
    setLoaded({ phase: 'loading' });
    api.list('pending').then(
      (proposals) => live && setLoaded({ phase: 'ready', proposals: newestFirst(proposals) }),
      (error: unknown) => {
        if (!live) return;
        if (error instanceof ApiError && error.code === 'unauthorized') expired.current();
        setLoaded({ phase: 'error' });
      },
    );
    return () => {
      live = false;
    };
  }, [api, attempt]);
  const drop = (id: string): void => setLoaded((now) => without(now, id));
  return { loaded, retry: () => setAttempt((count) => count + 1), drop };
}

/** The loaded list without the proposal `id`. */
function without(loaded: Loaded, id: string): Loaded {
  if (loaded.phase !== 'ready') return loaded;
  return { ...loaded, proposals: loaded.proposals.filter((p) => p.id !== id) };
}

/** Title row; the title takes focus when the page opens. */
function Header({ onBack }: { onBack?: () => void }) {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), []);
  return (
    <header className="files-header">
      {onBack && (
        <button type="button" className="button button-sm" onClick={onBack}>
          Back to chat
        </button>
      )}
      <h1 ref={title} tabIndex={-1} className="files-title">
        Review
      </h1>
    </header>
  );
}

function LoadError({ retry }: { retry: () => void }) {
  return (
    <div className="files-error" role="alert">
      <p>{REVIEW_LOAD_FAILED}</p>
      <button type="button" className="button" onClick={retry}>
        Try again
      </button>
    </div>
  );
}

interface ListProps extends ReviewPageProps {
  state: ReturnType<typeof useProposals>;
  onDecided: (proposal: ProposalItem, decision: Decision) => void;
}

function List({ state, api, onUnauthorized, onOpenAgent, onDecided }: ListProps) {
  const { loaded } = state;
  if (loaded.phase === 'loading') return <p role="status">Loading the proposals…</p>;
  if (loaded.phase === 'error') return <LoadError retry={state.retry} />;
  if (loaded.proposals.length === 0)
    return <p className="system-description">{NOTHING_TO_REVIEW}</p>;
  return (
    <ul className="agents-page-list" aria-label="Pending proposals">
      {loaded.proposals.map((proposal) => (
        <ProposalCard
          key={proposal.id}
          proposal={proposal}
          api={api}
          onUnauthorized={onUnauthorized}
          onOpenAgent={onOpenAgent}
          onDecided={onDecided}
        />
      ))}
    </ul>
  );
}

/**
 * Full-page Review view: the agents' pending skill proposals, newest first, each with its own
 * Accept and Reject; a quiet line when there is nothing to review.
 * @param props - the client, the expiry callback and the navigation handlers.
 * @returns the page.
 */
export function ReviewPage(props: ReviewPageProps) {
  const state = useProposals(props.api, props.onUnauthorized);
  const [status, setStatus] = useState('');
  const decided = (proposal: ProposalItem, decision: Decision): void => {
    state.drop(proposal.id);
    setStatus(`${proposal.name} was ${decision}.`);
    window.dispatchEvent(new Event(REVIEW_CHANGED_EVENT));
  };
  return (
    <div className="files-view system-view">
      <div className="system-column">
        <Header onBack={props.onBack} />
        <p className="system-intro">{REVIEW_INTRO}</p>
        <p className="system-status" role="status">
          {status}
        </p>
        <List {...props} state={state} onDecided={decided} />
      </div>
    </div>
  );
}
