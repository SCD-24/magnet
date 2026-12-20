import { useState } from 'react';
import { ApiError } from '../api';
import type { RowProps } from './SecretsSection';

export type SecretAllowUnattendedProps = Pick<RowProps, 'row' | 'secrets'> & {
  control: Pick<RowProps['control'], 'run' | 'stepUp'>;
};

const ON_DONE = 'Routines may now use this secret. It can take up to a minute to apply.';
const OFF_DONE =
  'Routines can no longer start new uses of this secret. A use that is already open can last up to 10 minutes.';
const STEP_UP_TEXT = "Confirm it's you to turn this on.";
const STEP_UP_FAILED_TEXT = "Could not confirm it's you. Try again.";
const HELP =
  "Lets an agent run commands with this secret in a routine's run, where nobody approves each use. While a command's window is open (up to 10 minutes), anything running as that agent on its computer can use the secret, not only that command. Each command that uses it is logged. Turning this on needs you to confirm it is you. Turning it off stops new uses; one already open can last up to 10 minutes.";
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

function Switch({ form, row, asking }: { form: Form; row: RowProps['row']; asking: boolean }) {
  return (
    <div className="settings-row">
      <button
        type="button"
        role="switch"
        aria-checked={form.on}
        aria-label={`Allow routines to use ${row.name}`}
        aria-describedby={`secret-${row.id}-unattended-help`}
        disabled={form.busy || asking}
        className="routine-switch"
        onClick={() => void form.toggle()}
      >
        <span className="routine-switch-thumb" aria-hidden="true" />
      </button>
      <span aria-hidden="true">Allow routines to use this secret</span>
    </div>
  );
}

export function SecretAllowUnattended(props: SecretAllowUnattendedProps) {
  const { row } = props;
  const form = useAllowSave(props);
  if (row.status === 'revoked') return null;
  const id = `secret-${row.id}-unattended`;
  return (
    <div>
      <Switch form={form} row={row} asking={row.askEachTime && !form.on} />
      <p id={`${id}-help`} className="settings-help">
        {row.askEachTime && !form.on ? ASKING_HELP : HELP}
      </p>
      {form.error !== '' && (
        <p id={`${id}-error`} className="field-error" role="alert">
          {form.error}
        </p>
      )}
      {form.verify && props.control.stepUp && (
        <button type="button" className="button" onClick={form.startStepUp}>
          Verify
          <span className="visually-hidden"> to allow routines to use {row.name}</span>
        </button>
      )}
    </div>
  );
}
