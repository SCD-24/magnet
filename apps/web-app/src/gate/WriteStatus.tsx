/** Props of WriteStatus. */
export interface WriteStatusProps {
  /** The sentence that reports the last write. */
  message: string;
  /** Starts the step-up redirect while a refused change waits on it; no button without it. */
  verify?: (() => void) | undefined;
  /** Accessible name of the Verify button, when "Verify" alone would be unclear on the page. */
  verifyLabel: string;
}

/**
 * The polite status line of a settings section and, while a change waits on a step-up (a fresh
 * sign-in), the Verify button that starts it.
 * @param props - the sentence, the step-up trigger and the button's name.
 * @returns the line and the button.
 */
export function WriteStatus({ message, verify, verifyLabel }: WriteStatusProps) {
  return (
    <>
      <p role="status" aria-live="polite" className="settings-status">
        {message}
      </p>
      {verify && (
        <button
          type="button"
          className="button button-primary"
          aria-label={verifyLabel}
          onClick={verify}
        >
          Verify
        </button>
      )}
    </>
  );
}
