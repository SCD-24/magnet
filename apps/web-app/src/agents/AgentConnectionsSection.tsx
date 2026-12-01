import { useId, useRef, useState } from 'react';
import { isUnauthorized, tooManyActionsCopy, type Agent } from '../api';
import { formatHandle } from '../chat/handle';
import type { ConnectionsApi } from '../connections/connectionsApi';
import { Switch } from '../routines/Switch';
import {
  loadConnectionRows,
  type AgentToolsRead,
  type ConnectionRow,
} from './agentConnectionsLoad';
import { useLoad } from './useLoad';

/** Props of AgentConnectionsSection. */
export interface AgentConnectionsSectionProps {
  api: ConnectionsApi;
  tools: AgentToolsRead;
  agent: Agent;
  onUnauthorized: () => void;
}

/** Status line of the section: a polite message, or an alert after a failure. */
interface Notice {
  text: string;
  failed: boolean;
}

type Access = Pick<ConnectionRow, 'granted' | 'write'>;

/** The rows with the access the user just saved applied over the loaded ones. */
function applied(rows: ConnectionRow[], saved: Record<string, Access>): ConnectionRow[] {
  return rows.map((row) => ({ ...row, ...saved[row.connection.id] }));
}

function accessText(row: ConnectionRow): string {
  if (!row.granted) return 'No access';
  return row.write ? 'Can read and change data' : 'Read only';
}

/** Saves one grant; a failed save resolves with its error (an expired session is reported). */
async function grant(props: AgentConnectionsSectionProps, row: ConnectionRow, write: boolean) {
  try {
    const id = row.connection.id;
    return { result: await props.api.grantAgentConnection(props.agent.id, id, { write }) };
  } catch (error) {
    if (isUnauthorized(error)) props.onUnauthorized();
    return { error };
  }
}

/** Access of the connections the grant replaced: they no longer hold any tools. */
function replacedAccess(ids: string[]): Record<string, Access> {
  return Object.fromEntries(ids.map((id) => [id, { granted: false, write: false }]));
}

/**
 * The agent's connections and the grant that saves one change. A second change while a save runs
 * is ignored, so the control keeps its focus; a failed save leaves the shown access as it was.
 */
function useAgentConnections(props: AgentConnectionsSectionProps) {
  const { api, tools, agent, onUnauthorized } = props;
  const load = useLoad(() => loadConnectionRows(api, tools, agent.id), agent.id, onUnauthorized);
  const [saved, setSaved] = useState<Record<string, Access>>({});
  const [notice, setNotice] = useState<Notice | null>(null);
  const saving = useRef(false);
  const change = async (row: ConnectionRow, write: boolean): Promise<void> => {
    if (saving.current) return;
    saving.current = true;
    const { result, error } = await grant(props, row, write);
    const own = { [row.connection.id]: { granted: true, write: result?.write ?? write } };
    if (result) {
      const replaced = replacedAccess(result.replaced_connection_ids);
      setSaved((all) => ({ ...all, ...replaced, ...own }));
    }
    setNotice(result ? savedNotice(row, result.write) : failedNotice(row, error));
    saving.current = false;
  };
  return { load, rows: load.data ? applied(load.data, saved) : null, notice, change };
}

function savedNotice(row: ConnectionRow, write: boolean): Notice {
  const state = write ? 'read and change data' : 'read only';
  return { text: `${row.connection.name} is set to ${state}.`, failed: false };
}

function failedNotice(row: ConnectionRow, error: unknown): Notice {
  const failed = `Could not change ${row.connection.name}. Try again.`;
  return { text: tooManyActionsCopy(error) ?? failed, failed: true };
}

type State = ReturnType<typeof useAgentConnections>;

function ConnectionRowView({ row, state }: { row: ConnectionRow; state: State }) {
  const { name, host } = row.connection;
  return (
    <li>
      <div className="settings-row">
        <Switch
          checked={row.write}
          label={`Allow ${name} to change data`}
          onChange={(next) => void state.change(row, next)}
        />
        <span aria-hidden="true">{name}</span>
      </div>
      <p className="settings-help">{`${host}. ${accessText(row)}.`}</p>
      {row.tools.length > 0 && <p className="settings-help">{`Tools: ${row.tools.join(', ')}.`}</p>}
      {!row.granted && <ReadOnlyButton row={row} state={state} />}
    </li>
  );
}

function ReadOnlyButton({ row, state }: { row: ConnectionRow; state: State }) {
  return (
    <button
      type="button"
      className="button button-sm"
      onClick={() => void state.change(row, false)}
    >
      {`Allow ${row.connection.name} read only`}
    </button>
  );
}

function Body({ state }: { state: State }) {
  if (state.load.failed) {
    return (
      <div role="alert">
        <p className="settings-help">Could not load the connections.</p>
        <button type="button" className="button button-sm" onClick={state.load.retry}>
          Try again
        </button>
      </div>
    );
  }
  if (!state.rows) return <p className="settings-help">Loading the connections…</p>;
  if (state.rows.length === 0) {
    return <p className="settings-help">No connections yet. Add one on the Connections page.</p>;
  }
  return (
    <ul className="provider-list">
      {state.rows.map((row) => (
        <ConnectionRowView key={row.connection.id} row={row} state={state} />
      ))}
    </ul>
  );
}

/**
 * Connections of one agent: each connection of the user with its tools and a switch that lets the
 * agent change data through it. Access starts read only. Keyed by agent where it is mounted.
 * @param props - the connections client, the agent and the unauthorized handler.
 * @returns the section.
 */
export function AgentConnectionsSection(props: AgentConnectionsSectionProps) {
  const headingId = useId();
  const state = useAgentConnections(props);
  return (
    <section className="settings-section" aria-labelledby={headingId}>
      <h3 id={headingId} tabIndex={-1} data-panel-section="connections">
        {`Connections for ${formatHandle(props.agent.handle)}`}
      </h3>
      <p className="settings-help">
        Access is read only. Turn a switch on to let this agent change data in that app: it can
        create, edit or delete things there.
      </p>
      <Body state={state} />
      <p className="settings-status" role={state.notice?.failed ? 'alert' : 'status'}>
        {state.notice?.text}
      </p>
    </section>
  );
}
