import { useRef, useState, type FormEvent } from 'react';
import { SettingsModal } from '../account/SettingsModal';
import { ApiError } from '../api';

const CANCEL_ID = 'confirm-dialog-cancel';

/** Props of ConfirmDialog. */
export interface ConfirmDialogProps {
  title: string;
  message: string;
  confirmLabel: string;
  /** Performs the action; the dialog closes through `onDone` once it resolves. */
  confirm: () => Promise<void>;
  /** Text shown when the action fails. */
  failedText: string;
  onUnauthorized: () => void;
  onClose: () => void;
  onDone: () => void;
}

/** Busy flag, failure text and the submit handler that runs the action once. */
function useConfirm(props: ConfirmDialogProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // Set synchronously so a second submit in the same tick never runs the action twice.
  const sending = useRef(false);
  const onSubmit = (event: FormEvent): void => {
    event.preventDefault();
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError('');
    props.confirm().then(props.onDone, (e: unknown) => {
      sending.current = false;
      setBusy(false);
      if (e instanceof ApiError && e.code === 'unauthorized') props.onUnauthorized();
      else setError(props.failedText);
    });
  };
  return { busy, error, onSubmit };
}

interface ConfirmActionsProps {
  busy: boolean;
  label: string;
  onClose: () => void;
}

function ConfirmActions({ busy, label, onClose }: ConfirmActionsProps) {
  return (
    <div className="new-agent-actions">
      <button id={CANCEL_ID} type="button" className="button" onClick={onClose}>
        Cancel
      </button>
      <button type="submit" className="button button-danger" disabled={busy}>
        {label}
      </button>
    </div>
  );
}

/**
 * Modal that asks the user to confirm an action that cannot be undone; Cancel takes focus first.
 * @param props - texts, the action and the close/done callbacks.
 * @returns the modal.
 */
export function ConfirmDialog(props: ConfirmDialogProps) {
  const { busy, error, onSubmit } = useConfirm(props);
  return (
    <SettingsModal
      title={props.title}
      closeLabel="Close"
      className="new-agent-modal"
      initialFocus={`#${CANCEL_ID}`}
      onClose={props.onClose}
    >
      <form className="new-agent" onSubmit={onSubmit} aria-busy={busy}>
        <p className="settings-help">{props.message}</p>
        <p role="alert" className="field-error">
          {error}
        </p>
        <ConfirmActions busy={busy} label={props.confirmLabel} onClose={props.onClose} />
      </form>
    </SettingsModal>
  );
}
