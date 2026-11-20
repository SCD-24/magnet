import type { DevGateView } from '@magnet/api-contract/plan-view';
import type { SetDevGateBody } from './plansApi';

/** Label of the switch that makes a pull request wait for the gate. */
export const REQUIRE_GATE_LABEL = 'Require the gate before a pull request';
/** Label of the switch that allows a lease-guarded force push of the plan branch. */
export const FORCE_LEASE_LABEL = 'Allow --force-with-lease on the plan branch';

/** One switch with its label and a visible On or Off word. */
function GateSwitch(props: {
  label: string;
  checked: boolean;
  disabled: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <label className="plan-switch">
      <input
        type="checkbox"
        role="switch"
        aria-label={props.label}
        checked={props.checked}
        disabled={props.disabled}
        onChange={(event) => props.onChange(event.target.checked)}
      />
      <span>{`${props.label}: ${props.checked ? 'On' : 'Off'}`}</span>
    </label>
  );
}

/** Props of {@link PlanGateSettings}. */
export interface PlanGateSettingsProps {
  settings: DevGateView;
  busy: boolean;
  /** Sets the named switch. */
  onSet: (body: SetDevGateBody) => void;
  /** Starts the step-up when switching the gate off needs it; absent when none can start. */
  onVerify?: () => void;
  needsStepUp: boolean;
}

/**
 * The two gate switches of the plan's agent. Switching the gate off may ask the user to confirm
 * it is them first; the Verify button then starts that.
 * @param props - the switches, whether an action runs, the setter and the step-up state.
 * @returns the switches.
 */
export function PlanGateSettings(props: PlanGateSettingsProps) {
  const { settings, busy, onSet, onVerify, needsStepUp } = props;
  return (
    <div className="plan-gate-settings">
      <GateSwitch
        label={REQUIRE_GATE_LABEL}
        checked={settings.require_gate}
        disabled={busy}
        onChange={(next) => onSet({ require_gate: next })}
      />
      <GateSwitch
        label={FORCE_LEASE_LABEL}
        checked={settings.force_with_lease}
        disabled={busy}
        onChange={(next) => onSet({ force_with_lease: next })}
      />
      {needsStepUp && onVerify && (
        <button type="button" className="plan-button" onClick={onVerify}>
          Verify and switch off
        </button>
      )}
    </div>
  );
}
