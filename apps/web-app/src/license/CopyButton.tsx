import { useEffect, useState } from 'react';

const COPIED_MS = 2000;

/** Props of CopyButton. */
export interface CopyButtonProps {
  /** What is copied. */
  text: string;
  /** The button's accessible name, which says what is copied, e.g. "Copy instance ID". */
  label: string;
}

/** Whether the text was just copied, and the function that copies it; "Copied" lasts two seconds. */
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

/**
 * A button that copies text to the clipboard and says "Copied" in a polite live region for two
 * seconds. It does nothing where the clipboard is not available.
 * @param props - the text and the button's name.
 * @returns the button and its live region.
 */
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
