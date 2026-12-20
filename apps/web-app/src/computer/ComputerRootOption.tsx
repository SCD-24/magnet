import { useId, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { ConfirmDialog } from '../agentsPage/ConfirmDialog';
import type { StepUpState } from '../auth';
import type { ComputerSettingsControl } from './useComputerSettings';

const ROOT_LABEL = 'Allow root';
const ROOT_HELP = 'Lets this agent run commands as root, for example to install a downloaded .deb.';
const ROOT_WARNING =
  "Root lets this agent change anything on this computer, including other agents' files, browser logins and screens. It can run as other agents. While any agent on the shared computer has root, secrets you attached to only one agent are not sent for any agent there; secrets for all agents still are. Turning root off does not undo what it changed, so reset the computer afterwards. After you turn root off, other agents' secrets that are set to only one agent stay off until you reset the computer. A reset does not erase home folders or /shared, so files root left there remain. Only turn it on for an agent you trust.";
const STEP_UP = "Confirm it's you to turn root on.";
const VERIFIED = 'Verified. Turn on Allow root and save again.';

const NO_SIGN_OUT = (): void => undefined;

export interface RootStepUp {
  agentId: string;
  stepUp: (state: StepUpState) => Promise<void>;
  resumed: boolean;
}

interface RootSwitchProps {
  checked: boolean;
  disabled: boolean;
  onChange: (on: boolean) => void;
}

function RootSwitch({ checked, disabled, onChange }: RootSwitchProps) {
  const labelId = useId();
  const helpId = useId();
  return (
    <label className="placement-option placement-files">
      <input
        type="checkbox"
        role="switch"
        checked={checked}
        disabled={disabled}
        aria-labelledby={labelId}
        aria-describedby={helpId}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span id={labelId} className="placement-option-label">
        {ROOT_LABEL}
      </span>
      <span id={helpId} className="placement-option-help">
        {ROOT_HELP}
      </span>
    </label>
  );
}

function RootConfirm(props: { onConfirm: () => void; onClose: () => void }) {
  const stop = (event: FormEvent): void => event.stopPropagation();
  return createPortal(
    <div onSubmit={stop}>
      <ConfirmDialog
        title={ROOT_LABEL}
        message={ROOT_WARNING}
        confirmLabel={ROOT_LABEL}
        confirm={async () => props.onConfirm()}
        failedText="Couldn't turn root on. Try again."
        onUnauthorized={NO_SIGN_OUT}
        onClose={props.onClose}
        onDone={props.onClose}
      />
    </div>,
    document.body,
  );
}

function RootStepUpNote(props: { needed: boolean; shown: boolean; root?: RootStepUp | undefined }) {
  const { needed, shown, root } = props;
  if (!(needed || shown)) return null;
  const verify = (): void => {
    if (root)
      void root.stepUp({ approvalId: '', agentId: root.agentId, rootAgentId: root.agentId });
  };
  return (
    <div className="placement-files">
      <p role="alert" className="settings-help">
        {needed ? STEP_UP : VERIFIED}
      </p>
      {needed && root && (
        <button type="button" className="button button-primary" onClick={verify}>
          Verify
        </button>
      )}
    </div>
  );
}

export interface ComputerRootOptionProps {
  settings: ComputerSettingsControl;
  root?: RootStepUp | undefined;
}

export function ComputerRootOption({ settings, root }: ComputerRootOptionProps) {
  const [asking, setAsking] = useState(false);
  const [verified, setVerified] = useState(root?.resumed === true);
  const { draft, edit, saving } = settings;
  const close = (): void => setAsking(false);
  const change = (on: boolean): void => {
    setVerified(false);
    if (on) setAsking(true);
    else edit({ root_enabled: false });
  };
  return (
    <>
      <RootSwitch checked={draft.root_enabled} disabled={saving} onChange={change} />
      <RootStepUpNote needed={settings.stepUpRequired} shown={verified} root={root} />
      {asking && <RootConfirm onConfirm={() => edit({ root_enabled: true })} onClose={close} />}
    </>
  );
}
