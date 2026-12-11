import { useEffect, useState } from 'react';
import { ApiError } from '../api';
import type { RowProps } from './SecretsSection';

/** Props of SecretAskEachTime. */
export type SecretAskEachTimeProps = Pick<RowProps, 'row' | 'secrets'> & {
  control: Pick<RowProps['control'], 'run' | 'stepUp'>;
};

const ON_DONE =
  'Ask me each time is on. It can take up to a minute before an agent is asked every time.';
const OFF_DONE = 'Ask me each time is off.';
const STEP_UP_TEXT = "Confirm it's you to turn this off.";
const HELP =
  'An agent can use this secret only after you allow it for a command. Turning this off needs you to confirm it is you.';

/** Whether a failed call asks for a step-up (403 `step_up_required`). */
const needsStepUp = (error: unknown): boolean =>
  error instanceof ApiError && error.code === 'step_up_required';

/** The state the switch shows: the saved write's, until a reload brings a new stored state. */
function useShown(stored: boolean): [boolean, (saved: boolean) => void] {
  const [saved, setSaved] = useState<boolean | null>(null);
  useEffect(() => {
    setSaved(null);
  }, [stored]);
  return [saved ?? stored, setSaved];
}

/** The switch's save: turning it on needs no step-up, turning it off may ask for one. */
function useAskSave({ row, secrets, control }: SecretAskEachTimeProps) {
  const [error, setError] = useState('');
  const [verify, setVerify] = useState(false);
  const [busy, setBusy] = useState(false);
  const [on, setSaved] = useShown(row.askEachTime);
  const toggle = async (): Promise<void> => {
    const next = !on;
    let asked = false;
    const call = () =>
      secrets.updateRouting(row.id, { askEachTime: next }).catch((failure: unknown) => {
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
  return { error, verify, busy, on, toggle };
}

type AskForm = ReturnType<typeof useAskSave>;

/** The switch itself, with its label and help text. */
function AskSwitch({ row, form, id }: { row: RowProps['row']; form: AskForm; id: string }) {
  return (
    <>
      <div className="settings-row">
        <button
          type="button"
          role="switch"
          aria-checked={form.on}
          aria-label={`Ask me each time for ${row.name}`}
          aria-describedby={`${id}-help`}
          disabled={form.busy}
          className="routine-switch"
          onClick={() => void form.toggle()}
        >
          <span className="routine-switch-thumb" aria-hidden="true" />
        </button>
        <span aria-hidden="true">Ask me each time</span>
      </div>
      <p id={`${id}-help`} className="settings-help">
        {HELP}
      </p>
    </>
  );
}

/**
 * The "Ask me each time" switch of one secret. On: an agent gets the secret only inside a window
 * the user allowed. Off: needs a fresh step-up; the backend answers `step_up_required` and the
 * row then offers Verify, which signs in again and returns to Settings (the user flips it again).
 * Renders nothing for a revoked secret.
 * @param props - the row, the secrets client, the write runner and the step-up trigger.
 * @returns the switch with its help and any error.
 */
export function SecretAskEachTime(props: SecretAskEachTimeProps) {
  const { row } = props;
  const { stepUp } = props.control;
  const form = useAskSave(props);
  if (row.status === 'revoked') return null;
  const id = `secret-${row.id}-ask`;
  const verify = (): void => void stepUp?.({ approvalId: '', threadId: '', returnTo: 'settings' });
  return (
    <div>
      <AskSwitch {...{ row, form, id }} />
      {form.error !== '' && (
        <p id={`${id}-error`} className="field-error" role="alert">
          {form.error}
        </p>
      )}
      {form.verify && stepUp && (
        <button type="button" className="button" onClick={verify}>
          Verify
          <span className="visually-hidden"> to turn off ask me each time for {row.name}</span>
        </button>
      )}
    </div>
  );
}
