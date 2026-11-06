import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import type { ComputerSettings } from '@magnet/api-contract';
import type { RestartControl } from './useComputerRestart';
import type { ComputerSettingsControl } from './useComputerSettings';

interface Props {
  settings: ComputerSettingsControl;
  restart: RestartControl;
}

/** The line telling a shared computer's owner that every agent on it restarts. */
function Others({ saved }: { saved: ComputerSettings }) {
  if (saved.agents_on_vm <= 1 || saved.isolated) return null;
  return (
    <p className="placement-option-help">{`All ${saved.agents_on_vm} agents on this computer will restart.`}</p>
  );
}

/** Puts focus back on the button once a restart settles, as the button is disabled meanwhile. */
function useRefocus(restarting: boolean) {
  const button = useRef<HTMLButtonElement>(null);
  const was = useRef(restarting);
  useEffect(() => {
    if (was.current && !restarting) button.current?.focus();
    was.current = restarting;
  }, [restarting]);
  return button;
}

interface ConfirmProps {
  id: string;
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}

/** The required tick that background programs will stop and not come back. */
function ProgramsConfirm({ id, checked, disabled, onChange }: ConfirmProps) {
  return (
    <label className="placement-restart-confirm" htmlFor={id}>
      <input
        id={id}
        type="checkbox"
        required
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span>Background programs will stop and will not restart. I understand.</span>
    </label>
  );
}

function buttonText(saved: ComputerSettings, restarting: boolean): string {
  if (restarting) return 'Restarting…';
  return saved.isolated ? 'Restart to apply' : 'Restart computer';
}

/** Whether the button is off, and the click that sends the tick along and resets it. */
function useGate({ settings, restart }: Props) {
  const [confirmed, setConfirmed] = useState(false);
  const programs = settings.saved?.programs_running ?? false;
  const { dirty, saving } = settings;
  const isolated = settings.saved?.isolated ?? false;
  return {
    confirmed,
    setConfirmed,
    programs,
    blocked: dirty || saving || restart.restarting || (programs && !confirmed),
    go: (): void => {
      restart.restart(programs && confirmed, isolated);
      setConfirmed(false);
    },
  };
}

interface ButtonProps {
  saved: ComputerSettings;
  gate: { blocked: boolean; go: () => void };
  button: RefObject<HTMLButtonElement>;
  restarting: boolean;
}

function RestartButton({ saved, gate, button, restarting }: ButtonProps) {
  return (
    <button
      ref={button}
      type="button"
      className="button"
      disabled={gate.blocked}
      aria-busy={restarting ? 'true' : undefined}
      onClick={gate.go}
    >
      {buttonText(saved, restarting)}
    </button>
  );
}

/**
 * Restart to apply a stored size. Shown while the agent has a computer. If background programs run,
 * the user must tick that they will stop and not come back before the button works. It is off while
 * the form has unsaved changes or a save is in flight.
 * @param props - the settings control and the restart control.
 * @returns the restart section, or nothing when no computer exists yet.
 */
export function ComputerRestart(props: Props) {
  const { saved } = props.settings;
  const gate = useGate(props);
  const confirmId = useId();
  const button = useRefocus(props.restart.restarting);
  if (saved === null || saved.agents_on_vm < 1) return null;
  return (
    <section className="placement-restart" aria-label="Restart">
      <Others saved={saved} />
      {gate.programs && (
        <ProgramsConfirm
          id={confirmId}
          checked={gate.confirmed}
          disabled={props.restart.restarting}
          onChange={gate.setConfirmed}
        />
      )}
      <RestartButton {...{ saved, gate, button }} restarting={props.restart.restarting} />
    </section>
  );
}
