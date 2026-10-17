/** Props of Switch. */
export interface SwitchProps {
  checked: boolean;
  /** Accessible name. */
  label: string;
  disabled?: boolean;
  onChange: (next: boolean) => void;
}

/**
 * On/off switch: a native button with role="switch", so Space and Enter operate it.
 * @param props - state, label and change handler.
 * @returns the switch.
 */
export function Switch({ checked, label, disabled, onChange }: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className="routine-switch"
      onClick={() => onChange(!checked)}
    >
      <span className="routine-switch-thumb" aria-hidden="true" />
    </button>
  );
}
