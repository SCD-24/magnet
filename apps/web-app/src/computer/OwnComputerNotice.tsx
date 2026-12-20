import { useCallback, useEffect, useRef, useState, type FormEvent, type RefObject } from 'react';
import type { OwnComputer } from '@magnet/api-contract';
import { SettingsModal } from '../account/SettingsModal';
import { ApiError, isUnauthorized } from '../api';
import type { ComputerApi } from '../computerApi';

const MS_PER_SECOND = 1000;
const HTTP_CONFLICT = 409;
const HTTP_UNAVAILABLE = 503;
const CANCEL_ID = 'own-computer-cancel';
const WARNING =
  'Files, logins and downloads on that computer are lost for good. This cannot be undone.';

export const OWN_DELETED_TEXT = 'Its own computer was deleted.';
const BUSY_TEXT = "Couldn't delete it right now. Try again.";
const FAILED_TEXT = "Couldn't delete it. Try again later.";

function formatLastActive(seconds: number): string {
  return new Date(seconds * MS_PER_SECOND).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export function ownDeleteFailureText(error: unknown, handle: string): string {
  const status = error instanceof ApiError ? error.status : 0;
  if (status === HTTP_CONFLICT) {
    return `${handle} is using its own computer again. It was not deleted.`;
  }
  return status === HTTP_UNAVAILABLE ? BUSY_TEXT : FAILED_TEXT;
}

export interface OwnDeleteOptions {
  api: ComputerApi;
  agentId: string;
  handle: string;
  present: boolean;
  refresh: () => void;
  onUnauthorized: () => void;
}

export interface OwnDeleteControl {
  busy: boolean;
  message: string;
  clearMessage: () => void;
  statusRef: RefObject<HTMLParagraphElement | null>;
  remove: () => Promise<void>;
}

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

function reportFailure(error: unknown, o: OwnDeleteOptions, say: (text: string) => void): void {
  if (isUnauthorized(error)) o.onUnauthorized();
  else say(ownDeleteFailureText(error, o.handle));
  if (error instanceof ApiError && error.status === HTTP_CONFLICT) o.refresh();
}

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

function useReturnFocus(open: boolean): RefObject<HTMLButtonElement | null> {
  const button = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !open) button.current?.focus();
    wasOpen.current = open;
  }, [open]);
  return button;
}

export interface OwnComputerNoticeProps {
  own: OwnComputer;
  remove: () => Promise<void>;
  busy: boolean;
}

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
