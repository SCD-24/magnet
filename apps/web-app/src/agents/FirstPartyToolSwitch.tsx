import { useEffect, useId, useState } from 'react';
import { DEFAULT_AGENT_TOOLS, OPT_IN_AGENT_TOOLS, type AgentToolGrant } from '@magnet/api-contract';
import { ApiError, isUnauthorized, tooManyActionsCopy, type Api } from '../api';
import { useLoad } from './useLoad';

/** Props of FirstPartyToolSwitch: the backend and agent, plus which tool it grants and how it reads. */
export interface FirstPartyToolSwitchProps {
  api: Pick<Api, 'getAgentTools' | 'putAgentTools'>;
  agentId: string;
  onUnauthorized: () => void;
  /** Id of the first-party tool in DEFAULT_AGENT_TOOLS or OPT_IN_AGENT_TOOLS. */
  toolId: string;
  /** Visible label, also the switch's accessible name. */
  label: string;
  /** Shown in the alert when saving fails: "Could not change <description>. Try again." */
  description: string;
  /** Called with whether the agent has the tool, once known and after each change. */
  onToolChange?: (on: boolean) => void;
}

const STALE = 'This agent was changed elsewhere. Showing its current tools; try again.';
const HTTP_CONFLICT = 409;

/**
 * The allowlist with the tool added (as new agents get it) or removed, every other grant
 * unchanged.
 * @throws when the tool to add is in neither list: saving the list unchanged would report a
 * success that did not happen.
 */
function withTool(tools: readonly AgentToolGrant[], toolId: string, on: boolean): AgentToolGrant[] {
  const rest = tools.filter((grant) => grant.tool_id !== toolId);
  if (!on) return rest;
  const added = [...DEFAULT_AGENT_TOOLS, ...OPT_IN_AGENT_TOOLS].find(
    (grant) => grant.tool_id === toolId,
  );
  if (!added) throw new Error(`no grant known for `);
  return [...rest, { ...added, actions: [...added.actions] }];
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
 * latest tools and version are read right before the save, so a definition saved elsewhere
 * since the panel loaded does not make it stale. The click is the user's explicit action, so
 * it is sent with acknowledge. A 409 reloads through `onSaved`.
 */
function useSave(props: FirstPartyToolSwitchProps, onSaved: () => void) {
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const run = async (toolId: string, on: boolean) => {
    setSaving(true);
    setMessage('');
    try {
      const latest = await props.api.getAgentTools(props.agentId);
      const tools = withTool(latest.tools.map(toGrant), toolId, on);
      await props.api.putAgentTools(props.agentId, tools, latest.version, true);
      onSaved();
    } catch (error) {
      if (isUnauthorized(error)) props.onUnauthorized();
      const stale = error instanceof ApiError && error.status === HTTP_CONFLICT;
      if (stale) onSaved();
      const failed = `Could not change ${props.description}. Try again.`;
      setMessage(stale ? STALE : (tooManyActionsCopy(error) ?? failed));
    } finally {
      setSaving(false);
    }
  };
  return { saving, message, run };
}

/** Reads the tool's grant and saves a new definition version on each change; null while loading. */
function useToolToggle(props: FirstPartyToolSwitchProps): Toggle | null {
  const { api, agentId, onUnauthorized, toolId } = props;
  const load = useLoad(() => api.getAgentTools(agentId), agentId, onUnauthorized);
  const save = useSave(props, load.retry);
  const current = load.data;
  if (!current) return null;
  const on = current.tools.some((grant) => grant.tool_id === toolId);
  const change = () => void save.run(toolId, !on);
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
 * Switch that gives the agent a first-party tool or takes it away. It follows the active
 * definition's tools; each change saves a new definition version through the tools API.
 * @param props - backend, agent, unauthorized handler and the tool's id and wording.
 * @returns the switch with its error message.
 */
export function FirstPartyToolSwitch(props: FirstPartyToolSwitchProps) {
  const labelId = useId();
  const toggle = useToolToggle(props);
  const { onToolChange } = props;
  const known = toggle?.on;
  useEffect(() => {
    if (known !== undefined) onToolChange?.(known);
  }, [known, onToolChange]);
  if (!toggle) return null;
  return (
    <div className="first-party-tool-switch">
      <div className="settings-row">
        <SwitchButton toggle={toggle} labelId={labelId} />
        <span id={labelId}>{props.label}</span>
      </div>
      {toggle.message && (
        <p className="settings-help" role="alert">
          {toggle.message}
        </p>
      )}
    </div>
  );
}
