import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import type { RestartControl } from './useComputerRestart';
import type { ComputerSettingsControl } from './useComputerSettings';

export interface RestartSubject {
  exists: boolean;
  agentsOnVm: number;
  isolated: boolean;
  programsRunning: boolean;
  held: boolean;
}

export type ComputerRestartProps = { restart: RestartControl } & (
  { settings: ComputerSettingsControl } | { computer: RestartSubject }
);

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

function Others({ subject }: { subject: RestartSubject }) {
  if (subject.agentsOnVm <= 1 || subject.isolated) return null;
  return (
    <p className="placement-restart-note">{`All ${subject.agentsOnVm} agents on this computer will restart.`}</p>
  );
}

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
