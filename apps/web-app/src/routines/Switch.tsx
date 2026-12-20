export interface SwitchProps {
  checked: boolean;
  label: string;
  disabled?: boolean;
  onChange: (next: boolean) => void;
}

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
