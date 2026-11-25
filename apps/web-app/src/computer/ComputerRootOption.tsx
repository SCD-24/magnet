import { useId, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { ConfirmDialog } from '../agentsPage/ConfirmDialog';
import type { ComputerSettingsControl } from './useComputerSettings';

const ROOT_LABEL = 'Allow root';
const ROOT_HELP = 'Lets this agent run commands as root, for example to install a downloaded .deb.';
const ROOT_WARNING =
  "Root lets this agent change anything on this computer, including other agents' files, browser logins and screens. It can run as other agents. While any agent on the shared computer has root, secrets you attached to only one agent are not sent for any agent there; secrets for all agents still are. Turning root off does not undo what it changed, so reset the computer afterwards. After you turn root off, other agents' secrets that are set to only one agent stay off until you reset the computer. A reset does not erase home folders or /shared, so files root left there remain. Only turn it on for an agent you trust.";

/** The confirmation only edits the draft, so it cannot fail or be unauthorized. */
const NO_SIGN_OUT = (): void => undefined;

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

/**
 * Rendered in the document body, not inside the settings form: a form cannot nest in a form, and
 * the dialog's submit must not reach the settings form's own submit (a React event bubbles
 * through a portal to its parents).
 */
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

/**
 * The Allow root switch. Turning it on asks first and only then changes the draft; turning it off
 * does not ask. Like the other settings it is saved with Save.
 * @param props - the computer settings control.
 * @returns the switch and, while asking, the confirmation.
 */
export function ComputerRootOption({ settings }: { settings: ComputerSettingsControl }) {
  const [asking, setAsking] = useState(false);
  const { draft, edit, saving } = settings;
  const close = (): void => setAsking(false);
  return (
    <>
      <RootSwitch
        checked={draft.root_enabled}
        disabled={saving}
        onChange={(on) => (on ? setAsking(true) : edit({ root_enabled: false }))}
      />
      {asking && <RootConfirm onConfirm={() => edit({ root_enabled: true })} onClose={close} />}
    </>
  );
}
