import { useState } from 'react';
import { ConfirmDialog } from '../agentsPage/ConfirmDialog';
import type { SkillItem, SkillReachApi } from './skillsApi';

/** Shown when a skill cannot be made available to all agents. */
export const WIDEN_FAILED = 'Could not make the skill available to all agents. Try again.';

/** What a scoped skill's reach control needs from the page. */
export interface SkillReachContext {
  api: Pick<SkillReachApi, 'widen'>;
  onUnauthorized: () => void;
  /** Reloads the skills after the skill was widened; gets the skill's name for the status line. */
  onWidened: (name: string) => void;
}

/** Props of SkillReach. */
export interface SkillReachProps {
  skill: SkillItem;
  /** The widen wiring; without it only the scope badge shows. */
  reach?: SkillReachContext;
}

/** Who the skill is scoped to: its agent's name, or a plain phrase when that agent has no name. */
function scopeText(skill: SkillItem): string {
  return skill.scope_agent_name ? `Only ${skill.scope_agent_name}` : 'Only one agent';
}

/** The confirm dialog that makes one skill available to all agents. */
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

/**
 * Scope badge of a skill that reaches one agent only, and the button that makes it available to
 * all agents. Renders nothing for an unscoped skill.
 * @param props - the skill and its widen wiring.
 * @returns the badge and button, or nothing.
 */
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
