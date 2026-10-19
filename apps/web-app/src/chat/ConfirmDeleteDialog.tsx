import { useRef, useState, type FormEvent } from 'react';
import { ApiError, describeApiError } from '../api';
import { SettingsModal } from '../account/SettingsModal';

const ERROR_ID = 'confirm-delete-error';
const INPUT_ID = 'confirm-delete-name';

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

function NameField({ name, form }: { name: string; form: Confirm }) {
  return (
    <div className="field">
      <label htmlFor={INPUT_ID}>
        Type <strong>{name}</strong> to confirm
      </label>
      <input
        id={INPUT_ID}
        type="text"
        value={form.typed}
        autoComplete="off"
        disabled={form.busy}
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
