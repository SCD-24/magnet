import { useEffect, useRef, useState } from 'react';

/** Props of ConfirmRemove. */
export interface ConfirmRemoveProps {
  /** Verb on the buttons, e.g. "Disconnect" or "Remove". */
  action: string;
  /** What the action applies to; read after the verb by screen readers, e.g. "Anthropic". */
  subject: string;
  /** The question asked before acting, e.g. "Disconnect Anthropic?". */
  question: string;
  /** Accessible name of the confirmation group, e.g. "Confirm disconnecting Anthropic". */
  groupLabel: string;
  /** Runs once the user confirms. Resolving `false` means it failed: the question closes. */
  onConfirm: () => void | Promise<boolean | void>;
}

type QuestionProps = ConfirmRemoveProps & { onCancel: () => void };

/** Runs the action; a result of `false` (it failed) closes the question like Cancel. */
function confirmThen({ onConfirm, onCancel }: QuestionProps): void {
  void Promise.resolve(onConfirm()).then((ok) => {
    if (ok === false) onCancel();
  });
}

function Question(props: QuestionProps) {
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => cancel.current?.focus(), []);
  return (
    <div role="group" aria-label={props.groupLabel} className="settings-confirm">
      <span>{props.question}</span>
      <button type="button" className="button button-deny" onClick={() => confirmThen(props)}>
        {props.action}
      </button>
      <button ref={cancel} type="button" className="button" onClick={props.onCancel}>
        Cancel
      </button>
    </div>
  );
}

/** Open/closed state; closing via cancel gives focus back to the button. */
function useConfirming() {
  const [confirming, setConfirming] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const restore = useRef(false);
  useEffect(() => {
    if (confirming || !restore.current) return;
    restore.current = false;
    button.current?.focus();
  }, [confirming]);
  const cancel = (): void => {
    restore.current = true;
    setConfirming(false);
  };
  return { confirming, open: () => setConfirming(true), cancel, button };
}

/**
 * A destructive action that asks first: a button that turns into "<question> [action] [Cancel]"
 * with focus on Cancel, and gives focus back to the button when cancelled.
 * @param props - the wording and the action to run once confirmed.
 * @returns the button, or the question while confirming.
 */
export function ConfirmRemove(props: ConfirmRemoveProps) {
  const { confirming, open, cancel, button } = useConfirming();
  if (confirming) return <Question {...props} onCancel={cancel} />;
  return (
    <button ref={button} type="button" className="button button-deny" onClick={open}>
      {props.action}
      <span className="visually-hidden"> {props.subject}</span>
    </button>
  );
}
