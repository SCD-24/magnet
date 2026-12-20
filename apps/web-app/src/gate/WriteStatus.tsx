export interface WriteStatusProps {
  message: string;
  verify?: (() => void) | undefined;
  verifyLabel: string;
}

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
