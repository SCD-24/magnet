/** Props of InlineError. */
export interface InlineErrorProps {
  message: string;
  onRetry: () => void;
  /** Disables the button and relabels it while a retry is in flight. */
  retrying?: boolean;
  className?: string;
}

/**
 * Inline error message with a Retry button.
 * @param props - message, retry callback, retrying flag and optional class name.
 * @returns the alert block.
 */
export function InlineError({ message, onRetry, retrying, className }: InlineErrorProps) {
  return (
    <div className={className ? `inline-error ${className}` : 'inline-error'} role="alert">
      <p className="inline-error-text">{message}</p>
      <button type="button" className="button" onClick={onRetry} disabled={retrying}>
        {retrying ? 'Retrying…' : 'Retry'}
      </button>
    </div>
  );
}
