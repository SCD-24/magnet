import type { MouseEvent } from 'react';
import { focusComposer } from './TeammateNudge';
import { FIRST_ROOM_HINT } from './nudges';

export interface RoomHintCardProps {
  label: string;
  onNewRoom: () => void;
  onDismiss: () => void;
  as?: 'li' | 'div';
}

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
