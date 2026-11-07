import type { ReactNode } from 'react';
import { SkillReach, type SkillReachContext } from './SkillReach';
import type { SkillItem } from './skillsApi';

/** Props of SkillCard. */
export interface SkillCardProps {
  skill: SkillItem;
  onEdit: () => void;
  /** Resets a built-in skill, or deletes one of the user's own (after confirmation). */
  onRemove: () => void;
  /** Opens the skill's history; without it the card has no History button. */
  onHistory?: () => void;
  /** The open history, shown under the actions. */
  history?: ReactNode;
  /** Makes a scoped skill available to all agents; without it the scope badge has no button. */
  reach?: SkillReachContext;
}

function Badges({ skill }: { skill: SkillItem }) {
  if (!skill.builtin) return null;
  return (
    <>
      <span className="system-badge">Built-in</span>
      {skill.customized && <span className="system-badge">Customized</span>}
    </>
  );
}

/** Reset to default for a customized built-in, Delete for one of the user's own, else nothing. */
function RemoveButton({ skill, onRemove }: Pick<SkillCardProps, 'skill' | 'onRemove'>) {
  if (skill.builtin && !skill.customized) return null;
  return (
    <button type="button" className="button button-sm" onClick={onRemove}>
      {skill.builtin ? 'Reset to default' : 'Delete'}
    </button>
  );
}

/** The description, then the scope badge and reach button of a scoped skill. */
function Details({ skill, reach }: Pick<SkillCardProps, 'skill' | 'reach'>) {
  return (
    <>
      <p className="system-description">{skill.description}</p>
      <SkillReach skill={skill} reach={reach} />
    </>
  );
}

/**
 * Card of one skill: name, badges, description and its actions.
 * @param props - the skill, its edit, remove and history actions and the open history.
 * @returns the card.
 */
export function SkillCard({ skill, onEdit, onRemove, onHistory, history, reach }: SkillCardProps) {
  const headingId = `skill-${skill.key}`;
  return (
    <li>
      <section className="system-card" aria-labelledby={headingId}>
        <h3 id={headingId} className="system-card-title">
          {skill.name} <Badges skill={skill} />
        </h3>
        <Details skill={skill} reach={reach} />
        <div className="app-actions">
          <button type="button" className="button button-sm" onClick={onEdit}>
            Edit
          </button>
          {onHistory && (
            <button type="button" className="button button-sm" onClick={onHistory}>
              History
            </button>
          )}
          <RemoveButton skill={skill} onRemove={onRemove} />
        </div>
        {history}
      </section>
    </li>
  );
}
