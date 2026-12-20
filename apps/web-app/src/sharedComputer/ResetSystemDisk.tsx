import { useEffect, useId, useRef, useState, type FormEvent, type RefObject } from 'react';
import { SettingsModal } from '../account/SettingsModal';
import { ProgramsConfirm } from '../computer/ComputerRestart';
import type { RestartControl } from '../computer/useComputerRestart';

const REPLACED = 'The system is replaced with a fresh copy from the image.';
const PACKAGES_REMOVED =
  'Installed packages are removed. Approved packages reinstall when the automatic reinstall switch is on.';
const PROGRAMS_STOP = 'Background programs stop.';

export const SHARED_RESET_EFFECTS: readonly string[] = [
  REPLACED,
  PACKAGES_REMOVED,
  "Files in each agent's home folder and browser logins are kept.",
  'All agents on this computer restart.',
  PROGRAMS_STOP,
];

export const OWN_RESET_EFFECTS: readonly string[] = [
  REPLACED,
  PACKAGES_REMOVED,
  "Files in this agent's home folder and browser logins are kept.",
  "This agent's computer restarts.",
  PROGRAMS_STOP,
];

const CANCEL_ID = 'reset-system-disk-cancel';

export interface ResetSystemDiskProps {
  restart: RestartControl;
  programsRunning: boolean;
  effects: readonly string[];
}

function useResetDialog(restart: RestartControl) {
  const [open, setOpen] = useState(false);
  const sent = useRef(false);
  const button = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (sent.current && !restart.restarting) {
      sent.current = false;
      setOpen(false);
    }
  }, [restart.restarting]);
  useEffect(() => {
    if (wasOpen.current && !open) button.current?.focus();
    wasOpen.current = open;
  }, [open]);
  const confirm = (confirmStopPrograms: boolean): void => {
    sent.current = true;
    restart.restart(confirmStopPrograms, false, true);
  };
  return { open, setOpen, button, confirm };
}

interface FormProps {
  effects: readonly string[];
  programsRunning: boolean;
  busy: boolean;
  onConfirm: (confirmStopPrograms: boolean) => void;
  onClose: () => void;
}

function ResetActions({
  busy,
  blocked,
  onClose,
}: { busy: boolean; blocked: boolean } & Pick<FormProps, 'onClose'>) {
  return (
    <div className="new-agent-actions">
      <button id={CANCEL_ID} type="button" className="button" disabled={busy} onClick={onClose}>
        Cancel
      </button>
      <button type="submit" className="button button-danger" disabled={busy || blocked}>
        {busy ? 'Resetting…' : 'Reset system disk'}
      </button>
    </div>
  );
}

function ResetForm({ effects, programsRunning, busy, onConfirm, onClose }: FormProps) {
  const [ticked, setTicked] = useState(false);
  const confirmId = useId();
  const blocked = programsRunning && !ticked;
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (!busy && !blocked) onConfirm(programsRunning && ticked);
  };
  return (
    <form className="new-agent" aria-busy={busy} onSubmit={submit}>
      <ul>
        {effects.map((effect) => (
          <li key={effect}>{effect}</li>
        ))}
      </ul>
      {programsRunning && (
        <ProgramsConfirm id={confirmId} checked={ticked} disabled={busy} onChange={setTicked} />
      )}
      <ResetActions busy={busy} blocked={blocked} onClose={onClose} />
    </form>
  );
}

function ResetButton({
  button,
  disabled,
  onOpen,
}: {
  button: RefObject<HTMLButtonElement | null>;
  disabled: boolean;
  onOpen: () => void;
}) {
  return (
    <button
      ref={button}
      type="button"
      className="button-danger-text"
      disabled={disabled}
      onClick={onOpen}
    >
      Reset system disk…
    </button>
  );
}

export function ResetSystemDisk({ restart, programsRunning, effects }: ResetSystemDiskProps) {
  const { open, setOpen, button, confirm } = useResetDialog(restart);
  const busy = restart.restarting;
  const close = (): void => {
    if (!busy) setOpen(false);
  };
  return (
    <>
      <ResetButton button={button} disabled={busy} onOpen={() => setOpen(true)} />
      {open && (
        <SettingsModal
          title="Reset system disk?"
          closeLabel="Close"
          className="new-agent-modal"
          initialFocus={`#${CANCEL_ID}`}
          onClose={close}
        >
          <ResetForm {...{ effects, programsRunning, busy, onClose: close }} onConfirm={confirm} />
        </SettingsModal>
      )}
    </>
  );
}
