import { useState } from 'react';
import { ApiError } from '../api';
import type { RowProps } from './SecretsSection';

export type SecretAllowUnattendedProps = Pick<RowProps, 'row' | 'secrets'> & {
  control: Pick<RowProps['control'], 'run' | 'stepUp'>;
};

const ON_DONE = 'Routines may now use this secret. It can take up to a minute to apply.';
const OFF_DONE =
  'Routines can no longer start commands that ask for this secret. One already open can last up to 10 minutes. An agent with its own computer still has it all the time.';
const STEP_UP_TEXT = "Confirm it's you to turn this on.";
const STEP_UP_FAILED_TEXT = "Could not confirm it's you. Try again.";
const HELP =
  'Lets an agent run commands that ask for this secret in routines, where nobody approves each use. While a command\'s window is open (up to 10 minutes), anything running as that agent on its computer can use the secret, not only that command. Each command that uses it is logged. Turning this on needs you to confirm it is you. Turning it off stops new commands; one already open can last up to 10 minutes. An agent with its own computer has the secret all the time, and an agent that wakes itself later from a chat can still run commands that ask for it, with this on or off, unless "Ask me each time" is on. Neither use is listed under Activity.';
const ASKING_HELP = 'Turn off "Ask me each time" first: a run with nobody there cannot be asked.';

const needsStepUp = (error: unknown): boolean =>
  error instanceof ApiError && error.code === 'step_up_required';

function useShown(row: RowProps['row']): [boolean, (saved: boolean) => void] {
  const [saved, setSaved] = useState<{ on: boolean; row: RowProps['row'] } | null>(null);
  const shown = saved !== null && saved.row === row ? saved.on : row.allowUnattended;
  return [shown, (on) => setSaved({ on, row })];
}

function useStepUpStart(stepUp: SecretAllowUnattendedProps['control']['stepUp'], fail: () => void) {
  return (): void => {
    stepUp?.({ approvalId: '', threadId: '', returnTo: 'settings' }).catch(fail);
  };
}

function useAllowSave({ row, secrets, control }: SecretAllowUnattendedProps) {
  const [error, setError] = useState('');
  const [verify, setVerify] = useState(false);
  const [busy, setBusy] = useState(false);
  const [on, setSaved] = useShown(row);
  const toggle = async (): Promise<void> => {
    const next = !on;
    let asked = false;
    const call = () =>
      secrets.updateRouting(row.id, { allowUnattended: next }).catch((failure: unknown) => {
        asked = needsStepUp(failure);
        throw failure;
      });
    setBusy(true);
    const failed = await control.run(call, next ? ON_DONE : OFF_DONE);
    setBusy(false);
    if (failed === null) setSaved(next);
    setVerify(asked);
    setError(asked ? STEP_UP_TEXT : (failed ?? ''));
  };
  const startStepUp = useStepUpStart(control.stepUp, () => setError(STEP_UP_FAILED_TEXT));
  return { error, verify, busy, on, toggle, startStepUp };
}

type Form = ReturnType<typeof useAllowSave>;

type SwitchProps = {
  form: Form;
  row: RowProps['row'];
  asking: boolean;
  describedBy: string;
  helpId: string;
  showHelp: boolean;
  onToggleHelp: () => void;
};

function Switch({ form, row, asking, describedBy, helpId, showHelp, onToggleHelp }: SwitchProps) {
  return (
    <div className="settings-row secret-toggle-row">
      <button
        type="button"
        role="switch"
        aria-checked={form.on}
        aria-label={`Allow routines to use ${row.name}`}
        aria-describedby={describedBy}
        disabled={form.busy || asking}
        className="routine-switch"
        onClick={() => void form.toggle()}
      >
        <span className="routine-switch-thumb" aria-hidden="true" />
      </button>
      <span aria-hidden="true" className="secret-toggle-label">
        Allow routines to use this secret
      </span>
      <button
        type="button"
        className="secret-info-toggle"
        aria-expanded={showHelp}
        aria-controls={helpId}
        aria-label={`About routines access for ${row.name}`}
        onClick={onToggleHelp}
      >
        ?
      </button>
    </div>
  );
}

function PrefixWarning({ id, host, active }: { id: string; host: string; active: boolean }) {
  return (
    <p
      id={id}
      className={
        active
          ? 'secret-unattended-warning secret-unattended-warning-active'
          : 'secret-unattended-warning'
      }
    >
      <strong>Warning:</strong> no path limit. A routine&apos;s command can send this secret on
      every request to {host === '' ? "this secret's host" : host}. Add a path in &quot;Edit
      routing&quot; to limit it.
    </p>
  );
}

function OwnComputerNote({ id }: { id: string }) {
  return (
    <p id={id} className="settings-help secret-toggle-help">
      Off does not cover agents with their own computer. Those allowed this secret have it all the
      time, in routines too. Off also does not cover an agent that wakes itself later from a chat.
      To stop both, turn on &quot;Ask me each time&quot;.
    </p>
  );
}

type FeedbackProps = { form: Form; row: RowProps['row']; canVerify: boolean };

function Feedback({ form, row, canVerify }: FeedbackProps) {
  return (
    <>
      {form.error !== '' && (
        <p id={`secret-${row.id}-unattended-error`} className="field-error" role="alert">
          {form.error}
        </p>
      )}
      {form.verify && canVerify && (
        <button type="button" className="button" onClick={form.startStepUp}>
          Verify
          <span className="visually-hidden"> to allow routines to use {row.name}</span>
        </button>
      )}
    </>
  );
}

export function SecretAllowUnattended(props: SecretAllowUnattendedProps) {
  const { row } = props;
  const [showHelp, setShowHelp] = useState(false);
  const form = useAllowSave(props);
  if (row.status === 'revoked') return null;
  const id = `secret-${row.id}-unattended`;
  const helpId = `${id}-help`;
  const asking = row.askEachTime && !form.on;
  const noLimit = row.pathPrefixes.length === 0 && !asking;
  const warningId = `${id}-prefix-warning`;
  const showNote = !form.on && !row.askEachTime;
  const noteId = `${id}-own-computer`;
  const describedBy = [noLimit && warningId, showNote && noteId, helpId].filter(Boolean).join(' ');
  return (
    <div className="secret-toggle-group">
      <Switch
        form={form}
        row={row}
        asking={asking}
        describedBy={describedBy}
        helpId={helpId}
        showHelp={showHelp}
        onToggleHelp={() => setShowHelp((open) => !open)}
      />
      {noLimit && <PrefixWarning id={warningId} host={row.host} active={form.on} />}
      {showNote && <OwnComputerNote id={noteId} />}
      <p
        id={helpId}
        className={showHelp || asking ? 'settings-help secret-toggle-help' : 'visually-hidden'}
      >
        {asking ? ASKING_HELP : HELP}
      </p>
      <Feedback form={form} row={row} canVerify={Boolean(props.control.stepUp)} />
    </div>
  );
}
