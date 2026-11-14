import {
  ModelTier,
  type ModelDecider,
  type ModelRouting,
  type PutModelRouting,
} from '@magnet/api-contract';
import { pinValue } from './useModelPicker';

/** The three tiers, in the order they are shown. */
export const TIERS: readonly ModelTier[] = ModelTier.options;

/** The editable routing: select values per tier and for the decider ('' = none). */
export interface RoutingDraft {
  tiers: Partial<Record<ModelTier, string>>;
  decider: string;
  allowStronger: boolean;
}

/**
 * Encodes a decider as a select value.
 * @param decider - the decider's source, provider and model.
 * @returns the select value.
 */
export function deciderValue(decider: ModelDecider): string {
  return JSON.stringify([decider.source, decider.provider ?? '', decider.model ?? '']);
}

function deciderOf(value: string): ModelDecider | null {
  if (value === '') return null;
  const [source, provider, model] = JSON.parse(value) as [ModelDecider['source'], string, string];
  return { source, ...(provider && { provider }), ...(model && { model }) };
}

/**
 * The draft a loaded routing starts from.
 * @param routing - the routing as GET returned it.
 * @returns the draft.
 */
export function draftOf(routing: ModelRouting): RoutingDraft {
  const tiers: RoutingDraft['tiers'] = {};
  for (const tier of TIERS) {
    const choice = routing.tiers[tier];
    if (choice) tiers[tier] = pinValue(choice.provider, choice.model);
  }
  const decider = routing.decider ? deciderValue(routing.decider) : '';
  return { tiers, decider, allowStronger: routing.allow_stronger };
}

/**
 * The PUT body for a draft.
 * @param draft - the edited routing.
 * @param version - the version the routing was loaded at.
 * @returns the body, with `expected_version` set to `version`.
 */
export function bodyOf(draft: RoutingDraft, version: number): PutModelRouting {
  const tiers: PutModelRouting['tiers'] = {};
  for (const tier of TIERS) {
    const value = draft.tiers[tier];
    if (!value) continue;
    const [provider, model] = JSON.parse(value) as [string, string];
    tiers[tier] = { provider, model };
  }
  const decider = deciderOf(draft.decider);
  return { tiers, decider, allow_stronger: draft.allowStronger, expected_version: version };
}

/**
 * Whether two drafts choose the same routing.
 * @param a - one draft.
 * @param b - the other draft.
 * @returns true when equal.
 */
export function sameDraft(a: RoutingDraft, b: RoutingDraft): boolean {
  return JSON.stringify(bodyOf(a, 0)) === JSON.stringify(bodyOf(b, 0));
}
