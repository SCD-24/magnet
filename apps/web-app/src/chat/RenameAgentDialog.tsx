import { useRef, useState, type FormEvent } from 'react';
import { ApiError, describeApiError, isUnauthorized, type Agent, type Api } from '../api';
import { SettingsModal } from '../account/SettingsModal';
import { validateHandle } from '../agents/agentHandle';
import { formatHandle } from './handle';

const INPUT_ID = 'rename-agent-handle';
const ERROR_ID = 'rename-agent-error';
const NOTE_ID = 'rename-agent-note';

export const NOT_ACTIVE_TEXT = 'This agent is archived, so it cannot be renamed.';

/** Props of RenameAgentDialog. */
export interface RenameAgentDialogProps {
  agent: Agent;
  api: Pick<Api, 'renameAgentHandle'>;
  onUnauthorized: () => void;
  onClose: () => void;
  /** Called with the agent the Platform returned once the handle is saved. */
  onRenamed: (agent: Agent) => void;
}

/** The handle as the API takes it: trimmed, without a leading @. */
function bare(text: string): string {
  return text.trim().replace(/^@+/, '');
}

function failureText(err: unknown, handle: string): string {
  if (err instanceof ApiError && err.reason === 'handle_taken') {
    return `${formatHandle(handle)} is taken. Choose another handle.`;
  }
  if (err instanceof ApiError && err.reason === 'not_active') return NOT_ACTIVE_TEXT;
  return describeApiError(err);
}

/** Sends the rename once at a time; a 401 signs out and any other failure is shown inline. */
function useSave(props: RenameAgentDialogProps, setError: (text: string) => void) {
  const { agent, api, onUnauthorized, onRenamed } = props;
  const [busy, setBusy] = useState(false);
  // Set synchronously so a second submit in the same tick never sends a second request.
  const sending = useRef(false);
  const failed = (handle: string) => (err: unknown) => {
    sending.current = false;
    setBusy(false);
    if (isUnauthorized(err)) onUnauthorized();
    else setError(failureText(err, handle));
  };
  const save = (handle: string): void => {
    sending.current = true;
    setBusy(true);
    Promise.resolve()
      .then(() => api.renameAgentHandle(agent.id, handle))
      .then(onRenamed, failed(handle));
  };
  return { busy, sending, save };
}

function useRename(props: RenameAgentDialogProps) {
  const { agent, onClose } = props;
  const [typed, setTyped] = useState(agent.handle.replace(/^@+/, ''));
  const [error, setError] = useState('');
  const { busy, sending, save } = useSave(props, setError);
  const onSubmit = (event: FormEvent): void => {
    event.preventDefault();
    if (busy || sending.current) return;
    const handle = bare(typed);
    const problem = validateHandle(handle) ?? '';
    setError(problem);
    if (problem) return;
    if (handle === agent.handle.replace(/^@+/, '')) onClose();
    else save(handle);
  };
  return { typed, setTyped, busy, error, onSubmit };
}

type Form = ReturnType<typeof useRename>;

function HandleField({ form, note }: { form: Form; note: string }) {
  return (
    <div className="field">
      <label htmlFor={INPUT_ID}>Handle</label>
      <input
        id={INPUT_ID}
        type="text"
        value={form.typed}
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        readOnly={form.busy}
        aria-invalid={form.error !== ''}
        aria-describedby={`${NOTE_ID} ${ERROR_ID}`}
        onFocus={(event) => event.currentTarget.select()}
        onChange={(event) => form.setTyped(event.target.value)}
      />
      <p id={NOTE_ID} className="role-card-desc">
        {note}
      </p>
    </div>
  );
}

function Actions({ busy, onClose }: { busy: boolean; onClose: () => void }) {
  return (
    <div className="new-agent-actions">
      <button type="button" className="button" onClick={onClose}>
        Cancel
      </button>
      <button type="submit" className="button button-primary" disabled={busy}>
        {busy ? 'Saving…' : 'Save'}
      </button>
    </div>
  );
}

/**
 * Modal that changes an agent's @handle: one labelled input holding the current handle, selected.
 * An invalid handle is an inline error, an unchanged one just closes, and a taken one is said so
 * and kept for editing. The note says the old handle keeps working for 30 days and that text
 * mentioning it is not rewritten.
 * @param props - the agent, the rename call and the callbacks.
 * @returns the modal.
 */
export function RenameAgentDialog(props: RenameAgentDialogProps) {
  const form = useRename(props);
  const old = formatHandle(props.agent.handle);
  const note = `The old ${old} keeps working for 30 days. Instructions or routines that mention it are not rewritten.`;
  return (
    <SettingsModal
      title="Rename agent"
      closeLabel="Close"
      className="new-agent-modal"
      initialFocus={`#${INPUT_ID}`}
      onClose={props.onClose}
    >
      <form className="new-agent" onSubmit={form.onSubmit} aria-busy={form.busy} noValidate>
        <HandleField form={form} note={note} />
        <p id={ERROR_ID} role="alert" className="field-error">
          {form.error}
        </p>
        <Actions busy={form.busy} onClose={props.onClose} />
      </form>
    </SettingsModal>
  );
}
