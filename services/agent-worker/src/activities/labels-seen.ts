import type { StepState } from '@magnet/runtime-contracts';
import type { GateCache, GateScope } from '../guard/gate-mode.js';

/**
 * What a step has seen that makes its taint labels incomplete, shared by every copy of the tool
 * context. `incomplete` turns true at the first label decision made with the gate not in enforce,
 * the first resumed state, restored round or settled result of unknown completeness, and the first
 * memory hit from a stored turn. It never goes back to false within an attempt; a suspension
 * carries it in `StepState.taintComplete`.
 */
export interface LabelsSeen {
  incomplete: boolean;
}

/** The gate scope of a step, with the ledger its answers write to (absent = not tracked). */
export interface LabelsScope extends GateScope {
  /** What the step has seen that makes its labels incomplete. */
  labels?: LabelsSeen;
}

/** Record that the step's labels may be missing a source. */
export function markIncomplete(ctx: { labels?: LabelsSeen }): void {
  if (ctx.labels !== undefined) ctx.labels.incomplete = true;
}

/**
 * Account for the rounds before a resume. Their label decisions are known complete only when the
 * state says so, and results the workflow added (message replies, delegation results, an answer)
 * carry labels of unknown completeness.
 */
export function markResumedLabels(ctx: { labels?: LabelsSeen }, resume: StepState): void {
  if (resume.taintComplete !== true || (resume.completed?.length ?? 0) > 0) markIncomplete(ctx);
}

/**
 * The gate scope of one step: every label decision that asks whether the gate is in enforce passes
 * through it, and one answer other than enforce leaves the step's labels incomplete for good.
 * @param ask - the cached gate-mode read of the step's agent.
 * @returns the scope and the ledger it writes.
 */
export function ledgerGate(ask: () => ReturnType<GateCache>): GateScope & { labels: LabelsSeen } {
  const labels: LabelsSeen = { incomplete: false };
  const gateEnforced = async () => {
    const enforced = await ask();
    if (!enforced) labels.incomplete = true;
    return enforced;
  };
  return { gateEnforced, labels };
}
