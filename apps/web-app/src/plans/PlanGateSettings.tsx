import type { DevGateView } from '@magnet/api-contract/plan-view';
import type { SetDevGateBody } from './plansApi';

export const REQUIRE_GATE_LABEL = 'Require the gate before a pull request';
export const FORCE_LEASE_LABEL = 'Allow --force-with-lease on the plan branch';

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

export interface PlanGateSettingsProps {
  settings: DevGateView;
  busy: boolean;
  onSet: (body: SetDevGateBody) => void;
  onVerify?: () => void;
  needsStepUp: boolean;
}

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
