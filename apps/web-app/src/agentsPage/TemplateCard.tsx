import type { AgentTemplateItem } from './agentTemplatesApi';

/** Props of TemplateCard. */
export interface TemplateCardProps {
  template: AgentTemplateItem;
  onEdit: () => void;
  /** Resets a built-in definition, or deletes one of the user's own (after confirmation). */
  onRemove: () => void;
  onCreateFrom: () => void;
}

function Badges({ template }: { template: AgentTemplateItem }) {
  if (!template.builtin) return null;
  return (
    <>
      <span className="system-badge">Built-in</span>
      {template.customized && <span className="system-badge">Customized</span>}
    </>
  );
}

/** Reset to default for a customized built-in, Delete for one of the user's own, else nothing. */
function RemoveButton({ template, onRemove }: Pick<TemplateCardProps, 'template' | 'onRemove'>) {
  if (template.builtin && !template.customized) return null;
  return (
    <button type="button" className="button button-sm" onClick={onRemove}>
      {template.builtin ? 'Reset to default' : 'Delete'}
    </button>
  );
}

/**
 * Card of one agent definition: title, badges, description and its actions.
 * @param props - the definition and the edit, remove and create-from actions.
 * @returns the card.
 */
export function TemplateCard({ template, onEdit, onRemove, onCreateFrom }: TemplateCardProps) {
  const headingId = `template-${template.key}`;
  const description = template.cardDescription || template.description;
  return (
    <li>
      <section className="system-card" aria-labelledby={headingId}>
        <h3 id={headingId} className="system-card-title">
          {template.title} <Badges template={template} />
        </h3>
        {description && <p className="system-description">{description}</p>}
        <div className="app-actions">
          <button type="button" className="button button-sm" onClick={onEdit}>
            Edit
          </button>
          <RemoveButton template={template} onRemove={onRemove} />
          <button type="button" className="button button-sm" onClick={onCreateFrom}>
            Create agent from this
          </button>
        </div>
      </section>
    </li>
  );
}
