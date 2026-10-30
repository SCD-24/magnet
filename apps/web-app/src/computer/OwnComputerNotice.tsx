import { useCallback, useEffect, useRef, useState, type FormEvent, type RefObject } from 'react';
import type { OwnComputer } from '@magnet/api-contract';
import { SettingsModal } from '../account/SettingsModal';
import { ApiError } from '../api';
import type { ComputerApi } from '../computerApi';

const MS_PER_SECOND = 1000;
const HTTP_CONFLICT = 409;
const HTTP_UNAVAILABLE = 503;
const CANCEL_ID = 'own-computer-cancel';
const WARNING =
  'Files, logins and downloads on that computer are lost for good. This cannot be undone.';

/** Announcements of the delete, read through the placement status line. */
export const OWN_DELETED_TEXT = 'Its own computer was deleted.';
const BUSY_TEXT = "Couldn't delete it right now. Try again.";
const FAILED_TEXT = "Couldn't delete it. Try again later.";

/**
 * Formats unix seconds as a short local date and time.
 * @param seconds - unix seconds.
 * @returns the display form.
 */
function formatLastActive(seconds: number): string {
  return new Date(seconds * MS_PER_SECOND).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

/**
 * Text announced for a failed delete.
 * @param error - what the delete rejected with.
 * @param handle - the agent's handle.
 * @returns the status text.
 */
export function ownDeleteFailureText(error: unknown, handle: string): string {
  const status = error instanceof ApiError ? error.status : 0;
  if (status === HTTP_CONFLICT) {
    return `${handle} is using its own computer again. It was not deleted.`;
  }
  return status === HTTP_UNAVAILABLE ? BUSY_TEXT : FAILED_TEXT;
}

/** What {@link useOwnDelete} needs. */
export interface OwnDeleteOptions {
  api: ComputerApi;
  agentId: string;
  handle: string;
  /** True while the status still reports the own computer. */
  present: boolean;
  /** Reads the status again. */
  refresh: () => void;
  onUnauthorized: () => void;
}

/** Result of {@link useOwnDelete}. */
export interface OwnDeleteControl {
  busy: boolean;
  /** What to announce about the last delete of this agent; empty before one or once cleared. */
  message: string;
  /** Forgets the message, e.g. when the user starts a placement edit or save. */
  clearMessage: () => void;
  /** Receives focus once a successful delete has removed the notice. */
  statusRef: RefObject<HTMLParagraphElement>;
  remove: () => Promise<void>;
}

/** Moves focus to the status line once armed and the notice is gone. */
function useFocusStatusWhenGone(present: boolean) {
  const statusRef = useRef<HTMLParagraphElement>(null);
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed || present) return;
    statusRef.current?.focus();
    setArmed(false);
  }, [armed, present]);
  const arm = useCallback(() => setArmed(true), []);
  return { statusRef, arm };
}

/** Message for a failed delete; signs out on a 401. A 409 also asks for a fresh status. */
function reportFailure(error: unknown, o: OwnDeleteOptions, say: (text: string) => void): void {
  if (error instanceof ApiError && error.code === 'unauthorized') o.onUnauthorized();
  else say(ownDeleteFailureText(error, o.handle));
  if (error instanceof ApiError && error.status === HTTP_CONFLICT) o.refresh();
}

/** One delete: announces the outcome, refreshes after a success and arms the focus move. */
async function attempt(o: OwnDeleteOptions, arm: () => void, say: (text: string) => void) {
  try {
    await o.api.deleteOwnComputer(o.agentId);
    say(OWN_DELETED_TEXT);
    arm();
    o.refresh();
  } catch (error) {
    reportFailure(error, o, say);
  }
}

/**
 * Deletes the agent's own computer and reports the outcome as a message. A success or a 409
 * refreshes the status; after a success focus goes to the status line once the notice is gone.
 * @param options - api, agent, whether the notice shows and the refresh and sign-out callbacks.
 * @returns busy flag, message, focus target and the delete action.
 */
export function useOwnDelete(options: OwnDeleteOptions): OwnDeleteControl {
  const [busy, setBusy] = useState(false);
  const [held, setHeld] = useState({ agentId: options.agentId, text: '' });
  const { statusRef, arm } = useFocusStatusWhenGone(options.present);
  const sending = useRef(false);
  const latest = useRef(options);
  latest.current = options;
  const remove = useCallback(async (): Promise<void> => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    const agentId = latest.current.agentId;
    const say = (text: string): void => setHeld({ agentId, text });
    say('');
    try {
      await attempt(latest.current, arm, say);
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }, [arm]);
  const clearMessage = useCallback(() => setHeld((prev) => ({ ...prev, text: '' })), []);
  const message = held.agentId === options.agentId ? held.text : '';
  return { busy, message, clearMessage, statusRef, remove };
}

interface DialogProps {
  busy: boolean;
  onConfirm: () => void;
  onClose: () => void;
}

function ConfirmForm({ busy, onConfirm, onClose }: DialogProps) {
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (!busy) onConfirm();
  };
  return (
    <form className="new-agent" aria-busy={busy} onSubmit={submit}>
      <p className="settings-help">{WARNING}</p>
      <div className="new-agent-actions">
        <button id={CANCEL_ID} type="button" className="button" disabled={busy} onClick={onClose}>
          Cancel
        </button>
        <button type="submit" className="button button-danger" disabled={busy}>
          {busy ? 'Deleting…' : 'Delete for good'}
        </button>
      </div>
    </form>
  );
}

function ConfirmOwnDelete(props: DialogProps) {
  return (
    <SettingsModal
      title="Delete its own computer?"
      closeLabel="Close"
      className="new-agent-modal"
      initialFocus={`#${CANCEL_ID}`}
      onClose={props.busy ? () => undefined : props.onClose}
    >
      <ConfirmForm {...props} />
    </SettingsModal>
  );
}

/** Returns focus to the button when the dialog closes. */
function useReturnFocus(open: boolean): RefObject<HTMLButtonElement> {
  const button = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !open) button.current?.focus();
    wasOpen.current = open;
  }, [open]);
  return button;
}

/** Props of OwnComputerNotice. */
export interface OwnComputerNoticeProps {
  own: OwnComputer;
  /** Deletes it; rejects with the failure. */
  remove: () => Promise<void>;
  /** True while the delete is running. */
  busy: boolean;
}

/**
 * The leftover own computer: what is kept, and a button that opens the confirm dialog.
 * @param props - the computer, the delete call and whether it is running.
 * @returns the notice with the button and, when asked, the dialog.
 */
export function OwnComputerNotice({ own, remove, busy }: OwnComputerNoticeProps) {
  const [open, setOpen] = useState(false);
  const button = useReturnFocus(open);
  const confirm = (): void => {
    void remove().finally(() => setOpen(false));
  };
  return (
    <div className="placement-own">
      <p className="placement-option-help">
        {`Its own computer is still kept (${own.state}, last used ${formatLastActive(own.last_active_at)})`}
      </p>
      <button
        ref={button}
        type="button"
        className="button"
        disabled={busy}
        onClick={() => setOpen(true)}
      >
        Delete its own computer
      </button>
      {open && <ConfirmOwnDelete busy={busy} onConfirm={confirm} onClose={() => setOpen(false)} />}
    </div>
  );
}
