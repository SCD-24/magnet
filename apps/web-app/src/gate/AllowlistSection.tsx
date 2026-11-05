import { useState, type FormEvent } from 'react';
import type { Agent } from '../api';
import { formatHandle } from '../chat/handle';
import type { AllowEntry, GateApi } from '../gateApi';
import { LIFT_DISCLOSURE } from './disclosure';
import { useGate } from './GateContext';
import { useGateWrite } from './useGateWrite';

const ALL_AGENTS = 'All agents';

/** Props of AllowlistSection. */
export interface AllowlistSectionProps {
  gate: GateApi;
  entries: AllowEntry[];
  agents: Agent[];
  reload: () => Promise<void>;
  onUnauthorized: () => void;
}

type Run = ReturnType<typeof useGateWrite>['run'];

function scopeOf(entry: AllowEntry, agents: Agent[]): string {
  if (entry.agentId === null) return ALL_AGENTS;
  const agent = agents.find((candidate) => candidate.id === entry.agentId);
  return agent ? formatHandle(agent.handle) : 'One agent';
}

interface ScopeProps {
  agents: Agent[];
  value: string;
  onChange: (agentId: string) => void;
}

function ScopeField({ agents, value, onChange }: ScopeProps) {
  return (
    <>
      <label htmlFor="gate-allow-agent">For</label>
      <select id="gate-allow-agent" value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">{ALL_AGENTS}</option>
        {agents.map((agent) => (
          <option key={agent.id} value={agent.id}>
            {formatHandle(agent.handle)}
          </option>
        ))}
      </select>
    </>
  );
}

interface AddFormProps {
  agents: Agent[];
  onAdd: (host: string, agentId: string | undefined) => Promise<boolean>;
}

function AddForm({ agents, onAdd }: AddFormProps) {
  const [host, setHost] = useState('');
  const [agentId, setAgentId] = useState('');
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    void onAdd(host.trim(), agentId || undefined).then((ok) => ok && setHost(''));
  };
  return (
    <form className="settings-row gate-form" onSubmit={submit}>
      <label htmlFor="gate-allow-host">Site</label>
      <input
        id="gate-allow-host"
        type="text"
        value={host}
        spellCheck={false}
        autoCapitalize="none"
        onChange={(event) => setHost(event.target.value)}
      />
      <ScopeField agents={agents} value={agentId} onChange={setAgentId} />
      <button type="submit" className="button" disabled={host.trim() === ''}>
        Allow site
      </button>
    </form>
  );
}

interface EntriesProps {
  entries: AllowEntry[];
  agents: Agent[];
  gate: GateApi;
  run: Run;
}

function Entries({ entries, agents, gate, run }: EntriesProps) {
  if (entries.length === 0) return <p className="settings-empty">No sites yet.</p>;
  return (
    <ul className="gate-list" aria-label="Allowed sites">
      {entries.map(({ id, host, ...entry }) => (
        <li key={id} className="gate-row">
          <span className="gate-host">{host}</span>
          <span className="settings-help">{scopeOf({ id, host, ...entry }, agents)}</span>
          <button
            type="button"
            className="button"
            aria-label={`Remove ${host}`}
            onClick={() => void run(() => gate.removeAllow(id), `Removed ${host}.`)}
          >
            Remove
          </button>
        </li>
      ))}
    </ul>
  );
}

/**
 * The exact sites the user allows, for all agents or for one.
 * @param props - client, rows, agents and callbacks.
 * @returns the section.
 */
export function AllowlistSection(props: AllowlistSectionProps) {
  const { gate, entries, agents } = props;
  const { message, run } = useGateWrite(props.reload, props.onUnauthorized);
  const { status } = useGate();
  const add = (host: string, agentId: string | undefined): Promise<boolean> =>
    run(() => gate.addAllow(host, agentId), `Allowed ${host}.`);
  const headingId = 'destination-allowlist-heading';
  return (
    <section id="destination-allowlist" className="settings-section" aria-labelledby={headingId}>
      <h3 id={headingId}>Allowed sites</h3>
      <p className="settings-help">
        Agents reach these sites without asking. Each is one exact site: no wildcards.
      </p>
      {status.mode === 'enforce' && <p className="settings-help">{LIFT_DISCLOSURE}</p>}
      <Entries {...{ entries, agents, gate, run }} />
      <AddForm agents={agents} onAdd={add} />
      <p role="status" aria-live="polite" className="settings-status">
        {message}
      </p>
    </section>
  );
}
