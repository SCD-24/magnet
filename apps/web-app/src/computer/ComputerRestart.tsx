import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import type { RestartControl } from './useComputerRestart';
import type { ComputerSettingsControl } from './useComputerSettings';

/** What the restart section needs to know about the computer it restarts. */
export interface RestartSubject {
  /** False while there is no computer to restart; the section is then not shown. */
  exists: boolean;
  /** Agents on the computer; more than one on a shared computer adds the warning line. */
  agentsOnVm: number;
  /** True for an agent's own computer: the button says 'Restart to apply'. */
  isolated: boolean;
  /** True while background programs run: the user must tick that they stop. */
  programsRunning: boolean;
  /** True while something else (unsaved changes, a save in flight) keeps the button off. */
  held: boolean;
}

/** Props of ComputerRestart: the agent tab's settings control, or a plain description of the computer. */
export type ComputerRestartProps = { restart: RestartControl } & (
  { settings: ComputerSettingsControl } | { computer: RestartSubject }
);

/** The computer the props describe; null until the agent tab's settings have loaded. */
function subjectOf(props: ComputerRestartProps): RestartSubject | null {
  if ('computer' in props) return props.computer;
  const { saved, dirty, saving } = props.settings;
  if (saved === null) return null;
  return {
    exists: saved.agents_on_vm >= 1,
    agentsOnVm: saved.agents_on_vm,
    isolated: saved.isolated,
    programsRunning: saved.programs_running,
    held: dirty || saving,
  };
}

/** The line telling a shared computer's owner that every agent on it restarts. */
function Others({ subject }: { subject: RestartSubject }) {
  if (subject.agentsOnVm <= 1 || subject.isolated) return null;
  return (
    <p className="placement-restart-note">{`All ${subject.agentsOnVm} agents on this computer will restart.`}</p>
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

/**
 * The required tick that background programs will stop and not come back.
 * @param props - the input id, its state and the change callback.
 * @returns the labelled checkbox.
 */
export function ProgramsConfirm({ id, checked, disabled, onChange }: ConfirmProps) {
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

function buttonText(subject: RestartSubject, restarting: boolean): string {
  if (restarting) return 'Restarting…';
  return subject.isolated ? 'Restart to apply' : 'Restart computer';
}

/** Whether the button is off, and the click that sends the tick along and resets it. */
function useGate(subject: RestartSubject | null, restart: RestartControl) {
  const [confirmed, setConfirmed] = useState(false);
  const programs = subject?.programsRunning ?? false;
  const held = subject?.held ?? false;
  const isolated = subject?.isolated ?? false;
  return {
    confirmed,
    setConfirmed,
    programs,
    blocked: held || restart.restarting || (programs && !confirmed),
    go: (): void => {
      restart.restart(programs && confirmed, isolated);
      setConfirmed(false);
    },
  };
}

interface ButtonProps {
  subject: RestartSubject;
  gate: { blocked: boolean; go: () => void };
  button: RefObject<HTMLButtonElement | null>;
  restarting: boolean;
}

function RestartButton({ subject, gate, button, restarting }: ButtonProps) {
  return (
    <button
      ref={button}
      type="button"
      className="button"
      disabled={gate.blocked}
      aria-busy={restarting ? 'true' : undefined}
      onClick={gate.go}
    >
      {buttonText(subject, restarting)}
    </button>
  );
}

/**
 * Restart to apply a stored size. Shown while the agent has a computer. If background programs run,
 * the user must tick that they will stop and not come back before the button works. It is off while
 * the form has unsaved changes or a save is in flight. It restarts whichever computer the restart
 * control was made for (an agent's or the shared one).
 * @param props - the settings control (agent tab) or the computer's description, and the restart control.
 * @returns the restart section, or nothing when no computer exists yet.
 */
export function ComputerRestart(props: ComputerRestartProps) {
  const subject = subjectOf(props);
  const gate = useGate(subject, props.restart);
  const confirmId = useId();
  const button = useRefocus(props.restart.restarting);
  if (subject === null || !subject.exists) return null;
  return (
    <section className="placement-restart" aria-label="Restart">
      <Others subject={subject} />
      {gate.programs && (
        <ProgramsConfirm
          id={confirmId}
          checked={gate.confirmed}
          disabled={props.restart.restarting}
          onChange={gate.setConfirmed}
        />
      )}
      <RestartButton {...{ subject, gate, button }} restarting={props.restart.restarting} />
    </section>
  );
}
