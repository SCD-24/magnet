import type { Turn } from './chatState';

interface ErrorTurnProps {
  turn: Turn;
  /** Sends the previous user text again; undefined hides Retry. */
  resend?: () => void;
  disabled?: boolean;
}

/**
 * A failed send: the error bubble, with Retry when the previous user text can be sent again.
 * @param props - the error turn, the resend and whether it is disabled.
 * @returns the list item.
 */
export function ErrorTurn({ turn, resend, disabled }: ErrorTurnProps) {
  return (
    <li className="turn turn-error status-error">
      <div className="turn-main">
        <div className="turn-bubble" role="alert">
          <p className="turn-text">{turn.text}</p>
        </div>
        {resend && (
          <p className="turn-meta">
            <button type="button" className="turn-retry" disabled={disabled} onClick={resend}>
              Retry
            </button>
          </p>
        )}
      </div>
    </li>
  );
}
