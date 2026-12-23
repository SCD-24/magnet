import { useState, type FormEvent } from 'react';
import type { Agent } from '../api';
import type { StepUpState } from '../auth';
import { formatHandle } from '../chat/handle';
import type { AllowEntry, GateApi } from '../gateApi';
import { SettingsFilterBar } from '../settings/SettingsFilterBar';
import { LIFT_DISCLOSURE } from './disclosure';
import { useGate } from './GateContext';
import { VERIFIED_TEXT } from './gateErrors';
import { useGateWrite } from './useGateWrite';
import { WriteStatus } from './WriteStatus';

const ALL_AGENTS = 'All agents';
const ALLOW_SEARCH_THRESHOLD = 4;

export interface AllowlistSectionProps {
  gate: GateApi;
  entries: AllowEntry[];
  agents: Agent[];
  reload: () => Promise<void>;
  stepUp: (state: StepUpState) => Promise<void>;
  onUnauthorized: () => void;
  resumeHost?: string | undefined;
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
  initialHost?: string | undefined;
}

function AddForm({ agents, onAdd, initialHost }: AddFormProps) {
  const [host, setHost] = useState(initialHost ?? '');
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
  const [query, setQuery] = useState('');
  if (entries.length === 0) return <p className="settings-empty">No sites yet.</p>;
  const trimmed = query.trim().toLowerCase();
  const visible = trimmed
    ? entries.filter((entry) =>
        `${entry.host} ${scopeOf(entry, agents)}`.toLowerCase().includes(trimmed),
      )
    : entries;
  return (
    <>
      {entries.length >= ALLOW_SEARCH_THRESHOLD && (
        <SettingsFilterBar
          searchLabel="Search allowed sites"
          searchPlaceholder="Search by site or agent…"
          query={query}
          onQueryChange={setQuery}
          summary={trimmed ? `Showing ${visible.length} of ${entries.length} sites` : undefined}
        />
      )}
      {visible.length === 0 ? (
        <p className="settings-empty">No allowed sites match your search.</p>
      ) : (
        <ul className="gate-list" aria-label="Allowed sites">
          {visible.map(({ id, host, ...entry }) => (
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
      )}
    </>
  );
}

const VERIFY_LABEL = 'Verify to allow this site for all agents';

function useAllowWrite(props: AllowlistSectionProps) {
  const verified = props.resumeHost ? VERIFIED_TEXT : '';
  const { message, run, verify } = useGateWrite(props.reload, props.onUnauthorized, verified);
  const add = (host: string, agentId: string | undefined): Promise<boolean> => {
    const toStepUp = (): void =>
      void props.stepUp({ approvalId: '', threadId: '', returnTo: 'settings', allowHost: host });
    const onVerify = agentId ? undefined : toStepUp;
    return run(() => props.gate.addAllow(host, agentId), `Allowed ${host}.`, onVerify);
  };
  return { message, run, verify, add };
}

export function AllowlistSection(props: AllowlistSectionProps) {
  const { gate, entries, agents, resumeHost } = props;
  const { message, run, verify, add } = useAllowWrite(props);
  const { status } = useGate();
  const headingId = 'destination-allowlist-heading';
  return (
    <section id="destination-allowlist" className="settings-section" aria-labelledby={headingId}>
      <h3 id={headingId}>Allowed sites</h3>
      <p className="settings-help">
        Agents reach these sites without asking. Each is one exact site: no wildcards.
      </p>
      {status.mode === 'enforce' && <p className="settings-help">{LIFT_DISCLOSURE}</p>}
      <Entries {...{ entries, agents, gate, run }} />
      <AddForm agents={agents} onAdd={add} initialHost={resumeHost} />
      <WriteStatus {...{ message, verify }} verifyLabel={VERIFY_LABEL} />
    </section>
  );
}
