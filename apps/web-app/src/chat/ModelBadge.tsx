import type { Agent } from '../api';
import { modelFamily, modelLabel } from './modelLabel';

/** Props of ModelBadge. */
export interface ModelBadgeProps {
  agent: Pick<Agent, 'model_id'>;
  /** Smaller badge for rail rows. */
  compact?: boolean;
  /** Id of the label element, for aria-describedby. */
  labelId?: string;
}

/**
 * Model label with a dot in the colour of the model family. Presentational: the caller supplies
 * any button or description semantics.
 * @param props - the agent, size and optional label id.
 * @returns the badge.
 */
export function ModelBadge({ agent, compact = false, labelId }: ModelBadgeProps) {
  return (
    <span
      className={compact ? 'model-badge model-badge-compact' : 'model-badge'}
      data-model={modelFamily(agent)}
    >
      <span className="model-badge-dot" aria-hidden="true" />
      <span id={labelId} className="model-badge-label">
        {modelLabel(agent)}
      </span>
    </span>
  );
}
