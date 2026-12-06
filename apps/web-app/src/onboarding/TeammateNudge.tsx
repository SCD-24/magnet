import type { MouseEvent } from 'react';

const TITLE_ID = 'teammate-nudge-title';

/** Props of TeammateNudge. */
export interface TeammateNudgeProps {
  /** Opens the New agent modal. */
  onNewAgent: () => void;
  /** Called after "Not now"; the caller stores the choice and removes the card. */
  onDismiss: () => void;
}

/** Moves focus to the conversation's composer: the card's buttons are about to go. */
export function focusComposer(from: HTMLElement): void {
  const scope = from.closest('.chat-main') ?? document;
  scope.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')?.focus();
}

function Actions({ onNewAgent, onDismiss }: TeammateNudgeProps) {
  const dismiss = (event: MouseEvent<HTMLButtonElement>): void => {
    focusComposer(event.currentTarget);
    onDismiss();
  };
  return (
    <div className="teammate-nudge-actions">
      <button type="button" className="button button-primary" onClick={onNewAgent}>
        New agent
      </button>
      <button type="button" className="button" onClick={dismiss}>
        Not now
      </button>
    </div>
  );
}

/**
 * A thread list item that tells a user with one agent that agents can work together in a room.
 * A labelled region, not a live region: it never takes focus on its own.
 * @param props - the New agent and dismiss callbacks.
 * @returns the card as a list item.
 */
export function TeammateNudge(props: TeammateNudgeProps) {
  return (
    <li className="teammate-nudge-item">
      <section className="teammate-nudge" aria-labelledby={TITLE_ID}>
        <h3 id={TITLE_ID} className="teammate-nudge-title">
          Add a teammate
        </h3>
        <p className="teammate-nudge-body">
          Agents can work together in a room. Create a second agent, for example a reviewer or a
          researcher, then put them in one room.
        </p>
        <Actions {...props} />
      </section>
    </li>
  );
}
