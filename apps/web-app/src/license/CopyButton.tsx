import { useEffect, useState } from 'react';

const COPIED_MS = 2000;

export interface CopyButtonProps {
  text: string;
  label: string;
}

function useCopy(text: string): [boolean, () => void] {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return undefined;
    const timer = window.setTimeout(() => setCopied(false), COPIED_MS);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const copy = (): void => {
    const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
    if (!clipboard) return;
    clipboard
      .writeText(text)
      .then(() => setCopied(true))
      .catch(() => undefined);
  };
  return [copied, copy];
}

export function CopyButton({ text, label }: CopyButtonProps) {
  const [copied, copy] = useCopy(text);
  return (
    <span className="license-copy">
      <button type="button" className="button button-sm" aria-label={label} onClick={copy}>
        Copy
      </button>
      <span role="status" className="license-copied">
        {copied ? 'Copied' : ''}
      </span>
    </span>
  );
}
