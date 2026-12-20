export interface InlineErrorProps {
  message: string;
  onRetry: () => void;
  retrying?: boolean;
  className?: string;
}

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
