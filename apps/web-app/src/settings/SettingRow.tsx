import { useId, type ReactNode } from 'react';

export interface SettingRowProps {
  label: string;
  help?: string;
  controlId?: string;
  heading?: boolean;
  labelId?: string;
  children: ReactNode;
}

interface RowLabelProps {
  id: string;
  label: string;
  controlId?: string;
  heading?: boolean;
}

function RowLabel({ id, label, controlId, heading }: RowLabelProps) {
  if (heading) {
    return (
      <h3 id={id} className="settings-view-row-label">
        {label}
      </h3>
    );
  }
  return controlId ? (
    <label id={id} htmlFor={controlId} className="settings-view-row-label">
      {label}
    </label>
  ) : (
    <span id={id} className="settings-view-row-label">
      {label}
    </span>
  );
}

function RowHelp({ id, help }: { id: string; help: string }) {
  return (
    <span id={id} className="settings-view-row-help">
      {help}
    </span>
  );
}

export function SettingRow(props: SettingRowProps) {
  const { label, help, controlId, heading, children } = props;
  const ownId = useId();
  const labelId = props.labelId ?? ownId;
  const helpId = useId();
  const group = !controlId;
  return (
    <div className="settings-view-row">
      <div className="settings-view-row-text">
        <RowLabel id={labelId} label={label} controlId={controlId} heading={heading} />
        {help && <RowHelp id={helpId} help={help} />}
      </div>
      <div
        className="settings-view-row-control"
        role={group ? 'group' : undefined}
        aria-labelledby={group ? labelId : undefined}
        aria-describedby={help && group ? helpId : undefined}
      >
        {children}
      </div>
    </div>
  );
}
