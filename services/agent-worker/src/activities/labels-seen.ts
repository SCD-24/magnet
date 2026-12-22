import type { StepState } from '@magnet/runtime-contracts';
import type { GateCache, GateScope } from '../guard/gate-mode.js';

export interface LabelsSeen {
  incomplete: boolean;
  unreadable?: boolean;
}

export interface LabelsScope extends GateScope {
  labels?: LabelsSeen;
}

export function markIncomplete(ctx: { labels?: LabelsSeen }): void {
  if (ctx.labels === undefined) return;
  ctx.labels.incomplete = true;
  ctx.labels.unreadable = true;
}

export function markResumedLabels(ctx: { labels?: LabelsSeen }, resume: StepState): void {
  if (resume.taintComplete !== true || (resume.completed?.length ?? 0) > 0) markIncomplete(ctx);
}

export function ledgerGate(ask: () => ReturnType<GateCache>): GateScope & { labels: LabelsSeen } {
  const labels: LabelsSeen = { incomplete: false };
  const gateEnforced = async () => {
    const enforced = await ask();
    if (!enforced) labels.incomplete = true;
    return enforced;
  };
  return { gateEnforced, labels };
}
