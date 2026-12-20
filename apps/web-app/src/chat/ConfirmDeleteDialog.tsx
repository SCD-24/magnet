import { useRef, useState, type FormEvent } from 'react';
import { describeApiError, isUnauthorized } from '../api';
import { SettingsModal } from '../account/SettingsModal';
import { COPIED_TEXT, COPY_FAILED_TEXT, selectContents, useCopy } from './useCopy';

const ERROR_ID = 'confirm-delete-error';
const INPUT_ID = 'confirm-delete-name';
const PROMPT_ID = 'confirm-delete-prompt';

export interface ConfirmDeleteDialogProps {
  title: string;
  name: string;
  description: string;
  confirmLabel: string;
  remove: () => Promise<void>;
  describeError?: (error: unknown) => string | undefined;
  onUnauthorized: () => void;
  onClose: () => void;
  onDeleted: () => void;
}

function useConfirm(props: ConfirmDeleteDialogProps) {
  const { name, remove, onUnauthorized, onDeleted, describeError } = props;
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const sending = useRef(false);
  const matches = typed === name;
  const onSubmit = (event: FormEvent): void => {
    event.preventDefault();
    if (!matches || busy || sending.current) return;
    sending.current = true;
    setBusy(true);
    setError('');
    Promise.resolve()
      .then(remove)
      .then(onDeleted, (e: unknown) => {
        sending.current = false;
        setBusy(false);
        if (isUnauthorized(e)) onUnauthorized();
        else setError(describeError?.(e) ?? describeApiError(e));
      });
  };
  return { typed, setTyped, busy, error, matches, onSubmit };
}

type Confirm = ReturnType<typeof useConfirm>;

function useCopyName(name: string) {
  const { state, copy } = useCopy();
  const ref = useRef<HTMLButtonElement>(null);
  const onClick = async (): Promise<void> => {
    let failed = false;
    await copy(name, () => {
      failed = true;
      selectContents(ref.current);
    });
    if (!failed) document.getElementById(INPUT_ID)?.focus();
  };
  return { ref, onClick: () => void onClick(), state };
}

const STATUS_TEXT = { idle: '', copied: COPIED_TEXT, failed: COPY_FAILED_TEXT };

function NameLabel({ name, busy }: { name: string; busy: boolean }) {
  const { ref, onClick, state } = useCopyName(name);
  return (
    <div className="confirm-delete-prompt">
      <span id={PROMPT_ID}>
        Type{' '}
        <button
          ref={ref}
          type="button"
          className="confirm-delete-copy"
          title="Copy to clipboard"
          disabled={busy}
          onClick={onClick}
        >
          {name}
        </button>{' '}
        to confirm
      </span>
      <span role="status" className="confirm-delete-copy-status">
        {STATUS_TEXT[state]}
      </span>
    </div>
  );
}

function NameField({ name, form }: { name: string; form: Confirm }) {
  return (
    <div className="field">
      <NameLabel name={name} busy={form.busy} />
      <input
        id={INPUT_ID}
        type="text"
        value={form.typed}
        autoComplete="off"
        disabled={form.busy}
        aria-labelledby={PROMPT_ID}
        aria-describedby={ERROR_ID}
        onChange={(event) => form.setTyped(event.target.value)}
      />
    </div>
  );
}

interface ActionsProps {
  form: Confirm;
  label: string;
  onClose: () => void;
}

function Actions({ form, label, onClose }: ActionsProps) {
  return (
    <div className="new-agent-actions">
      <button type="button" className="button" onClick={onClose}>
        Cancel
      </button>
      <button type="submit" className="button button-danger" disabled={!form.matches || form.busy}>
        {form.busy ? 'Deleting…' : label}
      </button>
    </div>
  );
}

export function ConfirmDeleteDialog(props: ConfirmDeleteDialogProps) {
  const form = useConfirm(props);
  return (
    <SettingsModal
      title={props.title}
      closeLabel="Close"
      className="new-agent-modal"
      initialFocus={`#${INPUT_ID}`}
      onClose={props.onClose}
    >
      <form className="new-agent" onSubmit={form.onSubmit} aria-busy={form.busy}>
        <p className="settings-help">{props.description}</p>
        <NameField name={props.name} form={form} />
        <p id={ERROR_ID} role="alert" className="field-error">
          {form.error}
        </p>
        <Actions form={form} label={props.confirmLabel} onClose={props.onClose} />
      </form>
    </SettingsModal>
  );
}
