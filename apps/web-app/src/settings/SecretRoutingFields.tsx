import { useId, useState } from 'react';
import { SECRET_MAX_PATH_PREFIXES, normalizePrefix } from '@magnet/api-contract';
import type { Agent } from '../api';
import { SecretErrorText } from '../chat/SecretRequestCard';
import { secretAgentName, secretAgentsText, secretPrefixesText } from '../chat/secretRequests';
import type { SecretSummary } from '@magnet/api-contract/secrets';
import type { SecretFields } from '../secretsApi';

export type RoutingValue = Pick<
  SecretFields,
  'pathPrefixes' | 'agentIds' | 'unscopedDefault' | 'respectExistingAuth'
>;

export const NO_ROUTING: RoutingValue = {
  pathPrefixes: [],
  agentIds: [],
  unscopedDefault: false,
  respectExistingAuth: false,
};

const ROOT_WARNING =
  'On a shared computer, an agent with root can pretend to be another of your agents. Only an agent with its own computer is fully separate.';
const AGENTS_HELP =
  'No agent can use this secret until you check it. On the shared computer, a checked agent gets it only during a command that asks for it. An agent with its own computer has it all the time.';
const DEFAULT_NEEDS_PREFIX =
  'Add a path prefix to use this. Without one, the secret already serves every path on the host.';
const DEFAULT_HELP = 'Also use this secret for paths no other secret on this host covers.';
const LOGIN_HELP = 'Do not replace a login the tool already sends.';

const PREFIX_HELP =
  'Limit this secret to paths on the host that start with a prefix, such as /repos/my-org. With none it serves any path.';
const filled = (prefixes: string[]): string[] => prefixes.filter((p) => p.trim() !== '');

function prefixProblem(raw: string, host: string): string | null {
  if (raw.trim() === '') return null;
  const result = normalizePrefix(raw.trim(), host.trim());
  return result.ok ? null : result.reason;
}

export function routingInvalid(value: RoutingValue, host: string): boolean {
  const { pathPrefixes } = value;
  return (
    filled(pathPrefixes).length > SECRET_MAX_PATH_PREFIXES ||
    pathPrefixes.some((raw) => prefixProblem(raw, host) !== null)
  );
}

export interface SecretRoutingFieldsProps {
  host: string;
  agents: Agent[];
  value: RoutingValue;
  onChange: (next: RoutingValue) => void;
}

type FieldsProps = SecretRoutingFieldsProps & { id: string };

interface EntryProps {
  id: string;
  index: number;
  host: string;
  text: string;
  onText: (text: string) => void;
  onRemove: () => void;
}

function PrefixInput({
  id,
  host,
  text,
  label,
  onText,
}: Omit<EntryProps, 'index' | 'onRemove'> & { label: string }) {
  const problem = prefixProblem(text, host);
  return (
    <input
      id={id}
      type="text"
      aria-label={label}
      value={text}
      autoComplete="off"
      spellCheck={false}
      aria-invalid={problem !== null}
      aria-describedby={problem ? `${id}-error` : undefined}
      onChange={(event) => onText(event.target.value)}
    />
  );
}

function PrefixEntry(props: EntryProps) {
  const { id, index, host, text, onRemove } = props;
  const problem = prefixProblem(text, host);
  const label = `Path prefix ${String(index + 1)}`;
  return (
    <li>
      <div className="settings-row">
        <PrefixInput {...props} label={label} />
        <button type="button" className="button button-sm" onClick={onRemove}>
          Remove<span className="visually-hidden"> {label.toLowerCase()}</span>
        </button>
      </div>
      <SecretErrorText id={`${id}-error`} text={problem ? `${label} ${problem}.` : ''} />
    </li>
  );
}

function withPrefixes(value: RoutingValue, list: string[]): RoutingValue {
  const scoped = filled(list).length > 0;
  return { ...value, pathPrefixes: list, unscopedDefault: scoped && value.unscopedDefault };
}

function AddPrefix({ full, onAdd }: { full: boolean; onAdd: () => void }) {
  return (
    <button type="button" className="button button-sm" disabled={full} onClick={onAdd}>
      Add path prefix
    </button>
  );
}

function PrefixList({ id, host, value, onChange }: FieldsProps) {
  const list = value.pathPrefixes;
  const set = (next: string[]): void => onChange(withPrefixes(value, next));
  const entry = (text: string, index: number) => (
    <PrefixEntry
      key={index}
      id={`${id}-prefix-${String(index)}`}
      {...{ index, host, text }}
      onText={(next) => set(list.map((old, at) => (at === index ? next : old)))}
      onRemove={() => set(list.filter((_old, at) => at !== index))}
    />
  );
  return (
    <fieldset className="settings-fieldset">
      <legend>Path prefixes</legend>
      <p className="settings-help">{PREFIX_HELP}</p>
      <ul className="settings-list">{list.map(entry)}</ul>
      <AddPrefix full={list.length >= SECRET_MAX_PATH_PREFIXES} onAdd={() => set([...list, ''])} />
    </fieldset>
  );
}

function toggled(ids: string[], id: string): string[] {
  return ids.includes(id) ? ids.filter((held) => held !== id) : [...ids, id];
}

function AgentOption(props: { agent: Agent; agents: Agent[]; on: boolean; onToggle: () => void }) {
  const { agent, agents, on, onToggle } = props;
  return (
    <label className="room-add-option">
      <input type="checkbox" checked={on} onChange={onToggle} />
      {secretAgentName(agents, agent.id)}
    </label>
  );
}

export function activeAgentIds(agents: Agent[]): string[] {
  return agents.filter((a) => a.status !== 'archived').map((a) => a.id);
}

function CheckAll({ agents, value, onChange }: Omit<FieldsProps, 'id' | 'host'>) {
  const active = activeAgentIds(agents);
  const all = active.length > 0 && active.every((id) => value.agentIds.includes(id));
  const next = all
    ? []
    : [...value.agentIds, ...active.filter((id) => !value.agentIds.includes(id))];
  return (
    <button
      type="button"
      className="button button-sm"
      disabled={active.length === 0}
      onClick={() => onChange({ ...value, agentIds: next })}
    >
      {all ? 'Uncheck all agents' : 'Check all agents'}
    </button>
  );
}

const AGENT_SEARCH_THRESHOLD = 6;

function AgentPicker({ id, agents, value, onChange }: FieldsProps) {
  const [query, setQuery] = useState('');
  const shown = agents.filter((a) => a.status !== 'archived' || value.agentIds.includes(a.id));
  const trimmed = query.trim().toLowerCase();
  const visible = trimmed
    ? shown.filter((agent) => secretAgentName(agents, agent.id).toLowerCase().includes(trimmed))
    : shown;
  return (
    <fieldset className="settings-fieldset" aria-describedby={`${id}-agents-help`}>
      <legend>Agents</legend>
      <p id={`${id}-agents-help`} className="settings-help">
        {AGENTS_HELP}
      </p>
      <div className="settings-row">
        <CheckAll {...{ agents, value, onChange }} />
        {shown.length >= AGENT_SEARCH_THRESHOLD && (
          <input
            type="search"
            className="input settings-filter-input"
            aria-label="Filter agents"
            placeholder="Filter agents…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        )}
      </div>
      <div className="agent-options">
        {visible.map((agent) => (
          <AgentOption
            key={agent.id}
            {...{ agent, agents }}
            on={value.agentIds.includes(agent.id)}
            onToggle={() => onChange({ ...value, agentIds: toggled(value.agentIds, agent.id) })}
          />
        ))}
      </div>
      <p className="settings-help">{ROOT_WARNING}</p>
    </fieldset>
  );
}

interface SwitchProps {
  id: string;
  label: string;
  help: string;
  on: boolean;
  disabled?: boolean;
  onToggle: () => void;
}

function SwitchButton({ id, on, disabled, onToggle }: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-labelledby={`${id}-label`}
      aria-describedby={`${id}-help`}
      disabled={disabled}
      className="routine-switch"
      onClick={onToggle}
    >
      <span className="routine-switch-thumb" aria-hidden="true" />
    </button>
  );
}

function Switch(props: SwitchProps) {
  return (
    <div>
      <div className="settings-row">
        <SwitchButton {...props} />
        <span id={`${props.id}-label`}>{props.label}</span>
      </div>
      <p id={`${props.id}-help`} className="settings-help">
        {props.help}
      </p>
    </div>
  );
}

function Switches({ id, value, onChange }: FieldsProps) {
  const set = (change: Partial<RoutingValue>): void => onChange({ ...value, ...change });
  const scoped = filled(value.pathPrefixes).length > 0;
  return (
    <>
      <Switch
        id={`${id}-default`}
        label="Use for other requests to this host"
        help={scoped ? DEFAULT_HELP : DEFAULT_NEEDS_PREFIX}
        on={value.unscopedDefault}
        disabled={!scoped}
        onToggle={() => set({ unscopedDefault: !value.unscopedDefault })}
      />
      <Switch
        id={`${id}-login`}
        label="Keep the tool's own login"
        help={LOGIN_HELP}
        on={value.respectExistingAuth}
        onToggle={() => set({ respectExistingAuth: !value.respectExistingAuth })}
      />
    </>
  );
}

export function SecretRoutingFields(props: SecretRoutingFieldsProps) {
  const shared = { ...props, id: `routing-${useId()}` };
  return (
    <>
      <PrefixList {...shared} />
      <AgentPicker {...shared} />
      <Switches {...shared} />
    </>
  );
}

export function routingBody(value: RoutingValue): RoutingValue {
  return { ...value, pathPrefixes: filled(value.pathPrefixes).map((p) => p.trim()) };
}

const MAX_INLINE_AGENTS = 3;
const COMPACT_AGENT_COUNT = 2;

function AgentsFact({ row, agents }: { row: SecretSummary; agents: Agent[] }) {
  const [expanded, setExpanded] = useState(false);
  if (row.agentIds.length <= MAX_INLINE_AGENTS) {
    return <>{secretAgentsText(row, agents)}</>;
  }
  const shown = expanded ? row.agentIds : row.agentIds.slice(0, COMPACT_AGENT_COUNT);
  const rest = row.agentIds.length - shown.length;
  return (
    <>
      {shown.map((id) => secretAgentName(agents, id)).join(', ')}{' '}
      <button
        type="button"
        className="where-link"
        aria-expanded={expanded}
        onClick={() => setExpanded((open) => !open)}
      >
        {expanded ? 'Show less' : `+${rest} more`}
      </button>
    </>
  );
}

export function RoutingFacts({ row, agents }: { row: SecretSummary; agents: Agent[] }) {
  return (
    <>
      <dt>Paths</dt>
      <dd>{secretPrefixesText(row)}</dd>
      <dt>Agents</dt>
      <dd>
        <AgentsFact row={row} agents={agents} />
      </dd>
    </>
  );
}
