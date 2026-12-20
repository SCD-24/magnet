import { useState } from 'react';
import { ApiError, isUnauthorized, tooManyActionsCopy, type Api } from '../api';
import { Switch } from '../routines/Switch';
import { isProposeOn, withPropose } from './skillsProposeTools';
import { useLoad } from './useLoad';

export interface SkillsProposeSwitchProps {
  api: Pick<Api, 'getAgentTools' | 'putAgentTools'>;
  agentId: string;
  onUnauthorized: () => void;
}

const LABEL = 'This agent may propose skills';
const HINT = 'It files proposals for you to review; it never saves a skill by itself.';
const FAILED = 'Could not change whether this agent may propose skills. Try again.';
const HTTP_CONFLICT = 409;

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
