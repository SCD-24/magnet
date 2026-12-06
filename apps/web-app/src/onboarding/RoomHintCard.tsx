import type { MouseEvent } from 'react';
import { focusComposer } from './TeammateNudge';
import { FIRST_ROOM_HINT } from './nudges';

/** Props of RoomHintCard. */
export interface RoomHintCardProps {
  /** Label of the main button: it names what New room will start with. */
  label: string;
  /** Opens the prefilled New room dialog; nothing is created until the user presses Create room there. */
  onNewRoom: () => void;
  /** Called after "Not now"; the caller stores the choice (the rail hint's flag) and removes the card. */
  onDismiss: () => void;
  /** `li` at the end of a thread list, `div` inside the empty state. */
  as?: 'li' | 'div';
}

/**
 * The rail's first-room hint as a card in the conversation, for screens under 1024px where the rail
 * hides it (a phone's drawer is closed, a tablet's rail shows icons only). A labelled region, not a
 * live region: it never takes focus on its own.
 * @param props - the label, the New room and dismiss callbacks, and the element to render.
 * @returns the card.
 */
export function RoomHintCard({ label, onNewRoom, onDismiss, as: Tag = 'li' }: RoomHintCardProps) {
  const dismiss = (event: MouseEvent<HTMLButtonElement>): void => {
    focusComposer(event.currentTarget);
    onDismiss();
  };
  return (
    <Tag className="teammate-nudge-item room-hint-item">
      <section className="teammate-nudge room-hint" aria-label="Room suggestion">
        <p className="teammate-nudge-body">{FIRST_ROOM_HINT}</p>
        <div className="teammate-nudge-actions">
          <button type="button" className="button button-primary" onClick={onNewRoom}>
            {label}
          </button>
          <button type="button" className="button" onClick={dismiss}>
            Not now
          </button>
        </div>
      </section>
    </Tag>
  );
}
