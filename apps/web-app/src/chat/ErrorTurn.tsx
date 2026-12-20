import type { Turn } from './chatState';

interface ErrorTurnProps {
  turn: Turn;
  resend?: () => void;
  disabled?: boolean;
}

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
