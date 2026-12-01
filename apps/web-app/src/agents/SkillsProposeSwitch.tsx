import { useState } from 'react';
import { ApiError, isUnauthorized, tooManyActionsCopy, type Api } from '../api';
import { Switch } from '../routines/Switch';
import { isProposeOn, withPropose } from './skillsProposeTools';
import { useLoad } from './useLoad';

/** Props of SkillsProposeSwitch. */
export interface SkillsProposeSwitchProps {
  api: Pick<Api, 'getAgentTools' | 'putAgentTools'>;
  agentId: string;
  onUnauthorized: () => void;
}

const LABEL = 'This agent may propose skills';
const HINT = 'It files proposals for you to review; it never saves a skill by itself.';
const FAILED = 'Could not change whether this agent may propose skills. Try again.';
const HTTP_CONFLICT = 409;

/**
 * Saves the allowlist with `propose` set on the skills grant. The latest tools and version are
 * read right before the save; the click is the user's explicit action, so it is sent with
 * acknowledge. A 409 means the definition changed in between: it is read again and saved once more.
 */
async function save(api: SkillsProposeSwitchProps['api'], agentId: string, on: boolean) {
  for (let attempt = 0; ; attempt += 1) {
    const latest = await api.getAgentTools(agentId);
    const tools = withPropose(
      latest.tools.map(({ tool_id, version, actions }) => ({ tool_id, version, actions })),
      on,
    );
    try {
      await api.putAgentTools(agentId, tools, latest.version, true);
      return;
    } catch (error) {
      const conflict = error instanceof ApiError && error.status === HTTP_CONFLICT;
      if (!conflict || attempt > 0) throw error;
    }
  }
}

/** Loads the agent's tools and saves the switch; `on` is null while they load. */
function useProposeToggle({ api, agentId, onUnauthorized }: SkillsProposeSwitchProps) {
  const load = useLoad(() => api.getAgentTools(agentId), agentId, onUnauthorized);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const on = load.data ? isProposeOn(load.data.tools) : null;
  const change = async (next: boolean): Promise<void> => {
    setSaving(true);
    setMessage('');
    try {
      await save(api, agentId, next);
    } catch (error) {
      if (isUnauthorized(error)) onUnauthorized();
      setMessage(tooManyActionsCopy(error) ?? FAILED);
    } finally {
      load.retry();
      setSaving(false);
    }
  };
  return { on, saving, message, change };
}

/**
 * Switch that lets the agent file skill proposals, by adding or removing `propose` on its skills
 * grant. It follows the active definition's tools; each change saves a new definition version
 * through the tools API.
 * @param props - backend, agent and unauthorized handler.
 * @returns the switch with its hint and error message; nothing while the tools load.
 */
export function SkillsProposeSwitch(props: SkillsProposeSwitchProps) {
  const { on, saving, message, change } = useProposeToggle(props);
  if (on === null) return null;
  return (
    <div className="skills-propose-switch">
      <div className="settings-row">
        <Switch
          checked={on}
          label={LABEL}
          disabled={saving}
          onChange={(next) => void change(next)}
        />
        <span aria-hidden="true">{LABEL}</span>
      </div>
      <p className="settings-help">{HINT}</p>
      {message && (
        <p className="settings-help" role="alert">
          {message}
        </p>
      )}
    </div>
  );
}
