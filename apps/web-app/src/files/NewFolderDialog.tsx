import { useRef, useState, type FormEvent } from 'react';
import { SettingsModal } from '../account/SettingsModal';
import { ApiError, isUnauthorized } from '../api';
import { validateFolderName } from './folderRules';
import { GENERIC_FAILURE } from './manageText';

const INPUT_ID = 'new-folder-name';
const REASON_ID = 'new-folder-reason';
const HTTP_PRECONDITION_FAILED = 412;

export interface NewFolderDialogProps {
  parent: string;
  siblingNames: string[];
  create: (name: string) => Promise<unknown>;
  onUnauthorized: () => void;
  onClose: () => void;
  onDone: (name: string) => void;
  onFailed: () => void;
}

function failureText(error: unknown, name: string): string {
  if (error instanceof ApiError && error.status === HTTP_PRECONDITION_FAILED) {
    return `A folder or file named ${name} already exists here.`;
  }
  return GENERIC_FAILURE('create the folder');
}

function useCreate(props: NewFolderDialogProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const sending = useRef(false);
  const run = (name: string): void => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError('');
    props.create(name).then(
      () => props.onDone(name),
      (e: unknown) => {
        sending.current = false;
        setBusy(false);
        if (isUnauthorized(e)) return props.onUnauthorized();
        setError(failureText(e, name));
        props.onFailed();
      },
    );
  };
  return { busy, error, run };
}

function useNewFolder(props: NewFolderDialogProps) {
  const [name, setName] = useState('');
  const { busy, error, run } = useCreate(props);
  const problem = validateFolderName(name, props.parent, { names: props.siblingNames });
  const reason = name === '' ? '' : problem;
  const valid = name !== '' && problem === '';
  const onSubmit = (event: FormEvent): void => {
    event.preventDefault();
    if (valid) run(name);
  };
  return { name, setName, busy, error, reason, valid, onSubmit };
}

function NameField(props: { name: string; reason: string; onChange: (name: string) => void }) {
  return (
    <>
      <label htmlFor={INPUT_ID}>Folder name</label>
      <input
        id={INPUT_ID}
        type="text"
        value={props.name}
        autoComplete="off"
        aria-describedby={REASON_ID}
        aria-invalid={props.reason !== ''}
        onChange={(e) => props.onChange(e.target.value)}
      />
      <p id={REASON_ID} role="status" aria-live="polite" className="field-error">
        {props.reason}
      </p>
    </>
  );
}

function Actions(props: { disabled: boolean; onClose: () => void }) {
  return (
    <div className="new-agent-actions">
      <button type="button" className="button" onClick={props.onClose}>
        Cancel
      </button>
      <button type="submit" className="button button-primary" disabled={props.disabled}>
        Create
      </button>
    </div>
  );
}

export function NewFolderDialog(props: NewFolderDialogProps) {
  const f = useNewFolder(props);
  return (
    <SettingsModal
      title="New folder"
      closeLabel="Close"
      className="new-agent-modal"
      initialFocus={`#${INPUT_ID}`}
      onClose={props.onClose}
    >
      <form className="new-agent" onSubmit={f.onSubmit} aria-busy={f.busy}>
        <NameField name={f.name} reason={f.reason} onChange={f.setName} />
        <p role="alert" className="field-error">
          {f.error}
        </p>
        <Actions disabled={!f.valid || f.busy} onClose={props.onClose} />
      </form>
    </SettingsModal>
  );
}
