import { useRef, type RefObject } from 'react';
import { CheckIcon, CopyIcon } from './CopyIcons';
import { COPIED_TEXT, COPY_FAILED_TEXT, selectContents, useCopy, type CopyState } from './useCopy';

export interface CodeBlockProps {
  code: string;
  language?: string;
}

function buttonText(state: CopyState): string {
  if (state === 'copied') return COPIED_TEXT;
  return state === 'failed' ? COPY_FAILED_TEXT : 'Copy';
}

interface CodeCopyProps {
  code: string;
  language?: string;
  target: RefObject<HTMLElement | null>;
}

function CodeCopyButton({ code, language, target }: CodeCopyProps) {
  const { state, copy } = useCopy();
  return (
    <button
      type="button"
      className="copy-button"
      aria-label={language ? `Copy ${language} code` : 'Copy code'}
      data-state={state}
      onClick={() => void copy(code, () => selectContents(target.current))}
    >
      {state === 'copied' ? <CheckIcon /> : <CopyIcon />}
      <span className="copy-button-label" aria-hidden="true">
        {buttonText(state)}
      </span>
    </button>
  );
}

export function CodeBlock({ code, language }: CodeBlockProps) {
  const pre = useRef<HTMLPreElement>(null);
  const label = language ?? 'text';
  return (
    <div className="code-block">
      <div className="code-block-header">
        <span className="code-block-lang">{label}</span>
        <CodeCopyButton code={code} language={language} target={pre} />
      </div>
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex */}
      <pre ref={pre} className="turn-code" tabIndex={0} aria-label={`${label} code`}>
        <code>{code}</code>
      </pre>
    </div>
  );
}
