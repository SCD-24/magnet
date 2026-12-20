import { useState } from 'react';
import { ConfirmDialog } from '../agentsPage/ConfirmDialog';
import type { SkillItem, SkillReachApi } from './skillsApi';

export const WIDEN_FAILED = 'Could not make the skill available to all agents. Try again.';

export interface SkillReachContext {
  api: Pick<SkillReachApi, 'widen'>;
  onUnauthorized: () => void;
  onWidened: (name: string) => void;
}

export interface SkillReachProps {
  skill: SkillItem;
  reach?: SkillReachContext;
}

function scopeText(skill: SkillItem): string {
  return skill.scope_agent_name ? `Only ${skill.scope_agent_name}` : 'Only one agent';
}

function WidenDialog({
  skill,
  reach,
  onClose,
}: {
  skill: SkillItem;
  reach: SkillReachContext;
  onClose: () => void;
}) {
  return (
    <ConfirmDialog
      title="Make available to all agents"
      message={`Make ${skill.name} available to all agents? Every agent will get this skill.`}
      confirmLabel="Make available"
      confirm={() => reach.api.widen(skill.key)}
      failedText={WIDEN_FAILED}
      onUnauthorized={reach.onUnauthorized}
      onClose={onClose}
      onDone={() => {
        onClose();
        reach.onWidened(skill.name);
      }}
    />
  );
}

export function SkillReach({ skill, reach }: SkillReachProps) {
  const [asking, setAsking] = useState(false);
  if (!skill.scope_agent_id) return null;
  return (
    <>
      <div className="app-actions">
        <span className="system-badge">{scopeText(skill)}</span>
        {reach && (
          <button type="button" className="button button-sm" onClick={() => setAsking(true)}>
            Make available to all agents
          </button>
        )}
      </div>
      {asking && reach && (
        <WidenDialog skill={skill} reach={reach} onClose={() => setAsking(false)} />
      )}
    </>
  );
}
