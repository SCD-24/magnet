import { useRef, useState, type FormEvent } from 'react';
import { ApiError, describeApiError } from '../api';
import { SettingsModal } from '../account/SettingsModal';
import { COPIED_TEXT, COPY_FAILED_TEXT, selectContents, useCopy } from './useCopy';

const ERROR_ID = 'confirm-delete-error';
const INPUT_ID = 'confirm-delete-name';
/** Labels the input via aria-labelledby: a <label> would also label the copy button inside it. */
const PROMPT_ID = 'confirm-delete-prompt';

/** Props of ConfirmDeleteDialog. */
export interface ConfirmDeleteDialogProps {
  title: string;
  /** What must be typed to enable the delete button (the room title or agent handle). */
  name: string;
  description: string;
  confirmLabel: string;
  /** Performs the permanent delete. */
  remove: () => Promise<void>;
  /** Text for a failure the caller knows; undefined falls back to the generic text. */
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
  // Set synchronously so a second submit in the same tick never sends a second request.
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
        if (e instanceof ApiError && e.code === 'unauthorized') onUnauthorized();
        else setError(describeError?.(e) ?? describeApiError(e));
      });
  };
  return { typed, setTyped, busy, error, matches, onSubmit };
}

type Confirm = ReturnType<typeof useConfirm>;

/**
 * Copy-the-name behaviour: copies on click, selects the text if the clipboard is blocked and
 * moves focus to the confirm input after a successful copy.
 * @param name - the text to copy.
 * @returns the button ref, its click handler and the copy state.
 */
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

/**
 * The input's label text, whose name is a copy button, followed by the copy status region.
 * @param props - the name and whether the form is busy.
 * @returns the label and the status.
 */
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

/**
 * Modal that asks the user to type the exact name of what they are about to delete permanently;
 * the danger button stays disabled until it matches.
 * @param props - texts, the delete call and the close/deleted callbacks.
 * @returns the modal.
 */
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
