import { useState } from 'react';
import { ApiError } from '../api';
import type { RowProps } from './SecretsSection';

export type SecretAskEachTimeProps = Pick<RowProps, 'row' | 'secrets'> & {
  control: Pick<RowProps['control'], 'run' | 'stepUp'>;
};

const ON_DONE =
  'Ask me each time is on. It can take up to a minute before an agent is asked every time.';
const OFF_DONE = 'Ask me each time is off.';
const STEP_UP_TEXT = "Confirm it's you to turn this off.";
const STEP_UP_FAILED_TEXT = "Could not confirm it's you. Try again.";
const HELP =
  'An agent can use this secret only after you allow it for a command. Turning this off needs you to confirm it is you.';

const needsStepUp = (error: unknown): boolean =>
  error instanceof ApiError && error.code === 'step_up_required';

function useShown(row: RowProps['row']): [boolean, (saved: boolean) => void] {
  const [saved, setSaved] = useState<{ on: boolean; row: RowProps['row'] } | null>(null);
  const shown = saved !== null && saved.row === row ? saved.on : row.askEachTime;
  return [shown, (on) => setSaved({ on, row })];
}

function useStepUpStart(
  stepUp: SecretAskEachTimeProps['control']['stepUp'],
  fail: (text: string) => void,
) {
  return (): void => {
    stepUp?.({ approvalId: '', threadId: '', returnTo: 'settings' }).catch(() =>
      fail(STEP_UP_FAILED_TEXT),
    );
  };
}

function useAskSave({ row, secrets, control }: SecretAskEachTimeProps) {
  const [error, setError] = useState('');
  const [verify, setVerify] = useState(false);
  const [busy, setBusy] = useState(false);
  const [on, setSaved] = useShown(row);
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
  const startStepUp = useStepUpStart(control.stepUp, setError);
  return { error, verify, busy, on, toggle, startStepUp };
}

type AskForm = ReturnType<typeof useAskSave>;

function AskSwitch({ row, form, id }: { row: RowProps['row']; form: AskForm; id: string }) {
  const [showHelp, setShowHelp] = useState(false);
  return (
    <>
      <div className="settings-row secret-toggle-row">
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
        <span aria-hidden="true" className="secret-toggle-label">
          Ask me each time
        </span>
        <button
          type="button"
          className="secret-info-toggle"
          aria-expanded={showHelp}
          aria-controls={`${id}-help`}
          aria-label={`About ask me each time for ${row.name}`}
          onClick={() => setShowHelp((open) => !open)}
        >
          ?
        </button>
      </div>
      <p
        id={`${id}-help`}
        className={showHelp ? 'settings-help secret-toggle-help' : 'visually-hidden'}
      >
        {HELP}
      </p>
    </>
  );
}

export function SecretAskEachTime(props: SecretAskEachTimeProps) {
  const { row } = props;
  const { stepUp } = props.control;
  const form = useAskSave(props);
  if (row.status === 'revoked') return null;
  const id = `secret-${row.id}-ask`;
  return (
    <div>
      <AskSwitch {...{ row, form, id }} />
      {form.error !== '' && (
        <p id={`${id}-error`} className="field-error" role="alert">
          {form.error}
        </p>
      )}
      {form.verify && stepUp && (
        <button type="button" className="button" onClick={form.startStepUp}>
          Verify
          <span className="visually-hidden"> to turn off ask me each time for {row.name}</span>
        </button>
      )}
    </div>
  );
}
