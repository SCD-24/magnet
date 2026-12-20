import { useState } from 'react';
import type { RepoCheckView } from '@magnet/api-contract/plan-view';
import type { usePlanChecks } from './usePlans';

export const UNBOUND_TEXT =
  'This command names no script, so nothing is bound: you approve the command text only.';
export const NO_CHECKS_NOTE = 'Plans for it can then ship without a check run.';

type Actions = ReturnType<typeof usePlanChecks>;

export type ApprovedActions = Pick<
  Actions,
  'busy' | 'setEnabled' | 'setPaths' | 'remove' | 'setNoChecks'
>;

export interface PlanChecksApprovedProps {
  approved: RepoCheckView[];
  noChecks: boolean;
  actions: ApprovedActions;
}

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

function parsePaths(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

function usePathsDraft(fromServer: string) {
  const [text, setText] = useState(fromServer);
  const [seen, setSeen] = useState(fromServer);
  if (seen !== fromServer) {
    setSeen(fromServer);
    if (text === seen) setText(fromServer);
  }
  return { text, setText };
}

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

function CheckDetails({ check, actions }: { check: RepoCheckView; actions: ApprovedActions }) {
  return (
    <details>
      <summary>{`Script and paths of ${check.id}`}</summary>
      <ScriptBlock script={check} />
      <PathsEditor check={check} busy={actions.busy} onSave={actions.setPaths} />
    </details>
  );
}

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
