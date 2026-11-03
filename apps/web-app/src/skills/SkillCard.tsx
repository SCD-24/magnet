import type { SkillItem } from './skillsApi';

/** Props of SkillCard. */
export interface SkillCardProps {
  skill: SkillItem;
  onEdit: () => void;
  /** Resets a built-in skill, or deletes one of the user's own (after confirmation). */
  onRemove: () => void;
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

/**
 * Card of one skill: name, badges, description and its actions.
 * @param props - the skill and the edit and remove actions.
 * @returns the card.
 */
export function SkillCard({ skill, onEdit, onRemove }: SkillCardProps) {
  const headingId = `skill-${skill.key}`;
  return (
    <li>
      <section className="system-card" aria-labelledby={headingId}>
        <h3 id={headingId} className="system-card-title">
          {skill.name} <Badges skill={skill} />
        </h3>
        <p className="system-description">{skill.description}</p>
        <div className="app-actions">
          <button type="button" className="button button-sm" onClick={onEdit}>
            Edit
          </button>
          <RemoveButton skill={skill} onRemove={onRemove} />
        </div>
      </section>
    </li>
  );
}
