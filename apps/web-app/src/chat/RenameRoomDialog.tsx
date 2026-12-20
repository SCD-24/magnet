import { useRef, useState, type FormEvent } from 'react';
import { ROOM_TITLE_MAX, type Room } from '@magnet/api-contract';
import { describeApiError, isUnauthorized, type Api } from '../api';
import { SettingsModal } from '../account/SettingsModal';
import { conflictRoom } from '../roomsApi';

const INPUT_ID = 'rename-room-title';
const ERROR_ID = 'rename-room-error';

export const EMPTY_TITLE_TEXT = 'Enter a room title.';
export const LONG_TITLE_TEXT = `Use ${String(ROOM_TITLE_MAX)} characters or fewer.`;
export const RENAME_CONFLICT_TEXT = 'The room changed elsewhere. Save again to rename it.';

export interface RenameRoomDialogProps {
  room: Room;
  api: Pick<Api, 'updateRoom'>;
  onUnauthorized: () => void;
  onClose: () => void;
  onRenamed: (room: Room) => void;
  onConflict: (room: Room) => void;
}

export function titleProblem(title: string): string {
  if (title === '') return EMPTY_TITLE_TEXT;
  return title.length > ROOM_TITLE_MAX ? LONG_TITLE_TEXT : '';
}

function useSave(props: RenameRoomDialogProps, setError: (text: string) => void) {
  const { room, api, onUnauthorized, onRenamed, onConflict } = props;
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const failed = (e: unknown): void => {
    sending.current = false;
    setBusy(false);
    const fresh = conflictRoom(e);
    if (fresh) onConflict(fresh);
    if (isUnauthorized(e)) onUnauthorized();
    else setError(fresh ? RENAME_CONFLICT_TEXT : describeApiError(e));
  };
  const save = (title: string): void => {
    sending.current = true;
    setBusy(true);
    Promise.resolve()
      .then(() => api.updateRoom(room.id, room.version, { title }))
      .then(onRenamed, failed);
  };
  return { busy, sending, save };
}

function useRename(props: RenameRoomDialogProps) {
  const { room, onClose } = props;
  const [typed, setTyped] = useState(room.title);
  const [error, setError] = useState('');
  const { busy, sending, save } = useSave(props, setError);
  const onSubmit = (event: FormEvent): void => {
    event.preventDefault();
    if (busy || sending.current) return;
    const title = typed.trim();
    const problem = titleProblem(title);
    setError(problem);
    if (problem) return;
    if (title === room.title) onClose();
    else save(title);
  };
  return { typed, setTyped, busy, error, onSubmit };
}

type Form = ReturnType<typeof useRename>;

function TitleField({ form }: { form: Form }) {
  return (
    <div className="field">
      <label htmlFor={INPUT_ID}>Room name</label>
      <input
        id={INPUT_ID}
        type="text"
        value={form.typed}
        autoComplete="off"
        readOnly={form.busy}
        aria-invalid={form.error !== '' && form.error !== RENAME_CONFLICT_TEXT}
        aria-describedby={ERROR_ID}
        onFocus={(event) => event.currentTarget.select()}
        onChange={(event) => form.setTyped(event.target.value)}
      />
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

export function RenameRoomDialog(props: RenameRoomDialogProps) {
  const form = useRename(props);
  return (
    <SettingsModal
      title="Rename room"
      closeLabel="Close"
      className="new-agent-modal"
      initialFocus={`#${INPUT_ID}`}
      onClose={props.onClose}
    >
      <form className="new-agent" onSubmit={form.onSubmit} aria-busy={form.busy} noValidate>
        <TitleField form={form} />
        <p id={ERROR_ID} role="alert" className="field-error">
          {form.error}
        </p>
        <Actions busy={form.busy} onClose={props.onClose} />
      </form>
    </SettingsModal>
  );
}
