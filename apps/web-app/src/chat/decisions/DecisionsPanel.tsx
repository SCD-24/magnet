import type { ThreadDecision } from '@magnet/api-contract';
import { forwardRef } from 'react';
import type { Agent } from '../../api';
import { DecisionRow, whenOf } from './DecisionRow';
import {
  CAP_TEXT,
  DECISIONS_CAP,
  EMPTY_HELP,
  EMPTY_TEXT,
  HELP_TEXT,
  LOADING_TEXT,
  LOAD_FAILED_TEXT,
  PANEL_ID,
  PILL_NOTE,
  panelTitle,
  staleText,
  type DecisionsScope,
} from './decisionsText';
import type { DecisionsState } from './useDecisions';

interface PanelProps {
  state: DecisionsState;
  agents: Agent[];
  scope: DecisionsScope;
  onRetry: () => void;
}

function LoadError({ retry }: { retry: () => void }) {
  return (
    <div className="files-error" role="alert">
      <p>{LOAD_FAILED_TEXT}</p>
      <button type="button" className="button" onClick={retry}>
        Try again
      </button>
    </div>
  );
}

function Stale({ at }: { at: string | null }) {
  const label = at === null ? undefined : whenOf(at);
  return (
    <p role="status" className="settings-help">
      {staleText(label ?? 'earlier')}
    </p>
  );
}

function List({ items, agents }: { items: ThreadDecision[]; agents: Agent[] }) {
  const newestFirst = [...items].reverse();
  return (
    <ul className="decision-list">
      {newestFirst.map((d) => (
        <DecisionRow key={d.id} decision={d} agents={agents} />
      ))}
    </ul>
  );
}

function Body({ state, agents, onRetry }: Omit<PanelProps, 'scope'>) {
  const { decisions, failed, fetchedAt } = state;
  if (decisions === null) {
    if (failed) return <LoadError retry={onRetry} />;
    return <p role="status">{LOADING_TEXT}</p>;
  }
  if (decisions.length === 0) {
    return (
      <>
        <p>{EMPTY_TEXT}</p>
        <p className="decision-help">{EMPTY_HELP}</p>
      </>
    );
  }
  return (
    <>
      {failed && <Stale at={fetchedAt} />}
      {decisions.length >= DECISIONS_CAP && <p className="decision-help">{CAP_TEXT}</p>}
      <List items={decisions} agents={agents} />
      {decisions.some((d) => d.tainted !== false) && <p className="decision-help">{PILL_NOTE}</p>}
    </>
  );
}

export const DecisionsPanel = forwardRef<HTMLHeadingElement, PanelProps>(function DecisionsPanel(
  { state, agents, scope, onRetry },
  heading,
) {
  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrollable region must be keyboard focusable
    <section id={PANEL_ID} className="decisions-panel" aria-label="Decisions" tabIndex={0}>
      <h3 className="decisions-title" tabIndex={-1} ref={heading}>
        {panelTitle(scope)}
      </h3>
      <p className="decision-help">{HELP_TEXT}</p>
      <Body state={state} agents={agents} onRetry={onRetry} />
    </section>
  );
});
