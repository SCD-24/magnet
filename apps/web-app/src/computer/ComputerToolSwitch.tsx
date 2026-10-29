import { useId, useState } from 'react';
import { DEFAULT_AGENT_TOOLS, type AgentToolGrant } from '@magnet/api-contract';
import { ApiError, type Api } from '../api';
import { useLoad } from '../agents/useLoad';

/** Props of ComputerToolSwitch. */
export interface ComputerToolSwitchProps {
  api: Pick<Api, 'getAgentTools' | 'putAgentTools'>;
  agentId: string;
  onUnauthorized: () => void;
}

const COMPUTER_TOOL_ID = 'computer';
const LABEL = 'Let this agent use its computer';
const SAVE_FAILED = 'Could not change the computer setting. Try again.';
const STALE = 'This agent was changed elsewhere. Showing its current tools; try again.';
const HTTP_CONFLICT = 409;

/** The grant a new computer entry gets: the same one new agents start with. */
const COMPUTER_GRANT = DEFAULT_AGENT_TOOLS.find(
  (grant) => grant.tool_id === COMPUTER_TOOL_ID,
) as AgentToolGrant;

/** The allowlist with computer added or removed, every other grant unchanged. */
function withComputer(tools: readonly AgentToolGrant[], on: boolean): AgentToolGrant[] {
  const rest = tools.filter((grant) => grant.tool_id !== COMPUTER_TOOL_ID);
  return on ? [...rest, COMPUTER_GRANT] : rest;
}

function toGrant({ tool_id, version, actions }: AgentToolGrant): AgentToolGrant {
  return { tool_id, version, actions };
}

interface Toggle {
  on: boolean;
  saving: boolean;
  message: string;
  change: () => void;
}

/**
 * Runs one save of the allowlist; reports success to `onSaved` and failure in `message`. The
 * click is the user's explicit action, so it is sent with acknowledge (the registry otherwise
 * refuses any tool-set change with eval_required). A 409 reloads through `onSaved`.
 */
function useSave(props: ComputerToolSwitchProps, onSaved: () => void) {
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const run = async (tools: AgentToolGrant[], version: number) => {
    setSaving(true);
    setMessage('');
    try {
      await props.api.putAgentTools(props.agentId, tools, version, true);
      onSaved();
    } catch (error) {
      if (error instanceof ApiError && error.code === 'unauthorized') props.onUnauthorized();
      const stale = error instanceof ApiError && error.status === HTTP_CONFLICT;
      if (stale) onSaved();
      setMessage(stale ? STALE : SAVE_FAILED);
    } finally {
      setSaving(false);
    }
  };
  return { saving, message, run };
}

/** Reads the computer grant and saves a new definition version on each change; null while loading. */
function useComputerToggle(props: ComputerToolSwitchProps): Toggle | null {
  const { api, agentId, onUnauthorized } = props;
  const load = useLoad(() => api.getAgentTools(agentId), agentId, onUnauthorized);
  const save = useSave(props, load.retry);
  const current = load.data;
  if (!current) return null;
  const on = current.tools.some((grant) => grant.tool_id === COMPUTER_TOOL_ID);
  const change = () =>
    void save.run(withComputer(current.tools.map(toGrant), !on), current.version);
  return { on, saving: save.saving, message: save.message, change };
}

function SwitchButton({ toggle, labelId }: { toggle: Toggle; labelId: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={toggle.on}
      aria-labelledby={labelId}
      disabled={toggle.saving}
      className="routine-switch"
      onClick={toggle.change}
    >
      <span className="routine-switch-thumb" aria-hidden="true" />
    </button>
  );
}

/**
 * Switch that gives the agent the computer tool or takes it away. It follows the active
 * definition's tools; each change saves a new definition version through the tools API.
 * @param props - backend, agent and unauthorized handler.
 * @returns the switch with its error message.
 */
export function ComputerToolSwitch(props: ComputerToolSwitchProps) {
  const labelId = useId();
  const toggle = useComputerToggle(props);
  if (!toggle) return null;
  return (
    <div className="computer-tool-switch">
      <div className="settings-row">
        <SwitchButton toggle={toggle} labelId={labelId} />
        <span id={labelId}>{LABEL}</span>
      </div>
      {toggle.message && (
        <p className="settings-help" role="alert">
          {toggle.message}
        </p>
      )}
    </div>
  );
}
