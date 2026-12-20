import type { Agent } from '../api';
import { modelFamily, modelLabel } from './modelLabel';

export interface ModelBadgeProps {
  agent: Pick<Agent, 'model_id'>;
  compact?: boolean;
  labelId?: string;
}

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
