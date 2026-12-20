import { useEffect, useRef, useState } from 'react';

export interface ConfirmRemoveProps {
  action: string;
  subject: string;
  question: string;
  groupLabel: string;
  onConfirm: () => void | Promise<boolean | void>;
  onOpen?: () => void;
}

type QuestionProps = ConfirmRemoveProps & { onCancel: () => void };

function confirmThen({ onConfirm, onCancel }: QuestionProps): void {
  void Promise.resolve(onConfirm()).then((ok) => {
    if (ok === false) onCancel();
  });
}

function Question(props: QuestionProps) {
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => cancel.current?.focus(), []);
  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Escape from the buttons inside bubbles to the group
    <div
      role="group"
      aria-label={props.groupLabel}
      className="settings-confirm"
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        props.onCancel();
      }}
    >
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

export function ConfirmRemove(props: ConfirmRemoveProps) {
  const { confirming, open, cancel, button } = useConfirming();
  if (confirming) return <Question {...props} onCancel={cancel} />;
  return (
    <button
      ref={button}
      type="button"
      className="button button-deny"
      onClick={() => {
        open();
        props.onOpen?.();
      }}
    >
      {props.action}
      <span className="visually-hidden"> {props.subject}</span>
    </button>
  );
}
