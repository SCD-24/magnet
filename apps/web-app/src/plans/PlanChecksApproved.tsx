import { useState } from 'react';
import type { RepoCheckView } from '@magnet/api-contract/plan-view';
import type { usePlanChecks } from './usePlans';

/** Shown instead of a script for a command that names none. */
export const UNBOUND_TEXT =
  'This command names no script, so nothing is bound: you approve the command text only.';
/** Shown under the no-checks switch. */
export const NO_CHECKS_NOTE = 'Plans for it can then ship without a check run.';

type Actions = ReturnType<typeof usePlanChecks>;

/** What {@link PlanChecksApproved} calls: the hook's actions and whether one runs. */
export type ApprovedActions = Pick<
  Actions,
  'busy' | 'setEnabled' | 'setPaths' | 'remove' | 'setNoChecks'
>;

/** Props of {@link PlanChecksApproved}. */
export interface PlanChecksApprovedProps {
  approved: RepoCheckView[];
  noChecks: boolean;
  actions: ApprovedActions;
}

/**
 * The script a command runs as plain text in a scrollable block, or the sentence that it names
 * none.
 * @param props - the script text and whether the command is bound to a script.
 * @returns the script or the unbound sentence.
 */
export function ScriptBlock({
  script,
}: {
  script: { script_text: string; script_bound: boolean };
}) {
  if (!script.script_bound) return <p className="plan-text">{UNBOUND_TEXT}</p>;
  return (
    <>
      <p className="plan-label">This command runs:</p>
      <pre className="plan-script">{script.script_text}</pre>
    </>
  );
}

/** A small button; `label` is its accessible name. */
function Action(props: { label: string; text: string; disabled?: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      className="plan-button"
      aria-label={props.label}
      disabled={props.disabled}
      onClick={props.onClick}
    >
      {props.text}
    </button>
  );
}

/** The non-empty trimmed lines of the paths text. */
function parsePaths(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * The editable draft of the paths text. It takes the server's paths when they change, unless the
 * user has edited the draft.
 * @param fromServer - the paths of the check as one newline-joined string.
 * @returns the draft text and its setter.
 */
function usePathsDraft(fromServer: string) {
  const [text, setText] = useState(fromServer);
  const [seen, setSeen] = useState(fromServer);
  if (seen !== fromServer) {
    // The server changed the paths: take them unless the user has edited the draft.
    setSeen(fromServer);
    if (text === seen) setText(fromServer);
  }
  return { text, setText };
}

/** The paths of a check, one per line, with a save button. */
function PathsEditor(props: { check: RepoCheckView; busy: boolean; onSave: Actions['setPaths'] }) {
  const { check } = props;
  const { text, setText } = usePathsDraft(check.paths.join('\n'));
  const paths = parsePaths(text);
  return (
    <div className="plan-paths">
      <label className="plan-label">
        {`Paths of ${check.id} (one per line)`}
        <textarea
          aria-label={`Paths of ${check.id}`}
          className="plan-input"
          rows={3}
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
      </label>
      <Action
        label={`Save paths of ${check.id}`}
        text="Save paths"
        disabled={props.busy}
        onClick={() => void props.onSave(check.id, paths)}
      />
    </div>
  );
}

/** The Remove button; a click asks for a confirmation before the check is removed. */
function RemoveButton(props: { id: string; busy: boolean; onRemove: Actions['remove'] }) {
  const [asking, setAsking] = useState(false);
  const { id } = props;
  if (!asking) {
    return (
      <Action
        label={`Remove ${id}`}
        text="Remove"
        disabled={props.busy}
        onClick={() => setAsking(true)}
      />
    );
  }
  return (
    <span className="plan-confirm">
      <Action
        label={`Confirm removing ${id}`}
        text="Confirm remove"
        disabled={props.busy}
        onClick={() => void props.onRemove(id)}
      />
      <Action label={`Cancel removing ${id}`} text="Cancel" onClick={() => setAsking(false)} />
    </span>
  );
}

/** One switch with a visible On or Off word. */
function CheckSwitch(props: {
  checked: boolean;
  label: string;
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
      <span>{props.checked ? 'On' : 'Off'}</span>
    </label>
  );
}

/** The script and paths of one check in an expander. */
function CheckDetails({ check, actions }: { check: RepoCheckView; actions: ApprovedActions }) {
  return (
    <details>
      <summary>{`Script and paths of ${check.id}`}</summary>
      <ScriptBlock script={check} />
      <PathsEditor check={check} busy={actions.busy} onSave={actions.setPaths} />
    </details>
  );
}

/** One approved check: its row with the switch, Remove and the script and paths expander. */
function CheckRow({ check, actions }: { check: RepoCheckView; actions: ApprovedActions }) {
  return (
    <tr>
      <td>{check.tier}</td>
      <th scope="row">{check.id}</th>
      <td>
        <code className="plan-code">{check.command}</code>
      </td>
      <td>
        <CheckSwitch
          checked={check.enabled}
          label={`Check ${check.id} on`}
          disabled={actions.busy}
          onChange={(next) => void actions.setEnabled(check.id, next)}
        />
      </td>
      <td>
        <RemoveButton id={check.id} busy={actions.busy} onRemove={actions.remove} />
        <CheckDetails check={check} actions={actions} />
      </td>
    </tr>
  );
}

const COLUMNS = ['Tier', 'Id', 'Command', 'Enabled', 'Actions'];

/** The header row of the approved checks table. */
function TableHead() {
  return (
    <thead>
      <tr>
        {COLUMNS.map((name) => (
          <th key={name} scope="col">
            {name}
          </th>
        ))}
      </tr>
    </thead>
  );
}

/** The approved checks as a table. */
function ApprovedTable({
  approved,
  actions,
}: {
  approved: RepoCheckView[];
  actions: ApprovedActions;
}) {
  return (
    <table className="plan-table">
      <caption className="plan-label">Approved checks</caption>
      <TableHead />
      <tbody>
        {approved.map((check) => (
          <CheckRow key={check.id} check={check} actions={actions} />
        ))}
      </tbody>
    </table>
  );
}

/**
 * The approved checks of the repository with a switch, a Remove button with a confirm step and a
 * script and paths expander each, and the switch that says the repository has no checks.
 * @param props - the approved checks, the no-checks setting and the actions.
 * @returns the approved checks section.
 */
export function PlanChecksApproved({ approved, noChecks, actions }: PlanChecksApprovedProps) {
  return (
    <section className="plan-section" aria-label="Approved checks">
      <h4>Approved checks</h4>
      {approved.length > 0 && <ApprovedTable approved={approved} actions={actions} />}
      <CheckSwitch
        checked={noChecks}
        label="This repository has no checks"
        disabled={actions.busy}
        onChange={(next) => void actions.setNoChecks(next)}
      />
      <p className="plan-muted">{NO_CHECKS_NOTE}</p>
    </section>
  );
}
