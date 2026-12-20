import type { AgentTemplateItem } from './agentTemplatesApi';

export interface TemplateCardProps {
  template: AgentTemplateItem;
  onEdit: () => void;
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

function RemoveButton({ template, onRemove }: Pick<TemplateCardProps, 'template' | 'onRemove'>) {
  if (template.builtin && !template.customized) return null;
  return (
    <button type="button" className="button button-sm" onClick={onRemove}>
      {template.builtin ? 'Reset to default' : 'Delete'}
    </button>
  );
}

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
