import { useId, type ReactNode } from 'react';

/** Props of SettingRow. */
export interface SettingRowProps {
  label: string;
  /** Optional help text shown under the label. */
  help?: string;
  /**
   * Id of the control the label belongs to. When omitted the label only names the row via
   * aria-labelledby on the control wrapper (a group).
   */
  controlId?: string;
  /** Renders the label as an h3 (a list of named items); not combined with controlId. */
  heading?: boolean;
  /** Overrides the label's id so a wrapper can reference it. */
  labelId?: string;
  children: ReactNode;
}

/** Props of RowLabel. */
interface RowLabelProps {
  id: string;
  label: string;
  controlId?: string;
  heading?: boolean;
}

/** The row's label: a real <label> when it points at a control, else plain text. */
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

/** The row's help text. */
function RowHelp({ id, help }: { id: string; help: string }) {
  return (
    <span id={id} className="settings-view-row-help">
      {help}
    </span>
  );
}

/**
 * One setting: label and help on the left, the control on the right (stacked on narrow widths).
 * @param props - label, optional help, optional id of the control and the control itself.
 * @returns the row; with controlId the label is a <label htmlFor>, otherwise it names a group.
 */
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
