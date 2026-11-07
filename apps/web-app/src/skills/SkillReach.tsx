import { useState } from 'react';
import { ApiError } from '../api';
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

/** The widen call of one skill, with its pending and failed states. */
function useWiden(skill: SkillItem, reach?: SkillReachContext) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const widen = async (): Promise<void> => {
    if (!reach) return;
    setBusy(true);
    setFailed(false);
    try {
      await reach.api.widen(skill.key);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'unauthorized') reach.onUnauthorized();
      setFailed(true);
      setBusy(false);
      return;
    }
    reach.onWidened(skill.name);
    setBusy(false);
  };
  return { busy, failed, widen };
}

/**
 * Scope badge of a skill that reaches one agent only, and the button that makes it available to
 * all agents. Renders nothing for an unscoped skill.
 * @param props - the skill and its widen wiring.
 * @returns the badge and button, or nothing.
 */
export function SkillReach({ skill, reach }: SkillReachProps) {
  const { busy, failed, widen } = useWiden(skill, reach);
  if (!skill.scope_agent_id) return null;
  return (
    <>
      <div className="app-actions">
        <span className="system-badge">{scopeText(skill)}</span>
        {reach && (
          <button type="button" className="button button-sm" disabled={busy} onClick={widen}>
            Make available to all agents
          </button>
        )}
      </div>
      {failed && (
        <p role="alert" className="system-description">
          {WIDEN_FAILED}
        </p>
      )}
    </>
  );
}
