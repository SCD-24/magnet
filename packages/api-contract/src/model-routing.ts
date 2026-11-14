import { z } from 'zod';
import { ModelPricing } from './model-selection.js';

/** The three model tiers a task can run on. */
export const ModelTier = z.enum(['fast', 'balanced', 'deep']);
/** Inferred type of {@link ModelTier}. */
export type ModelTier = z.infer<typeof ModelTier>;

/** Where a decision can come from: the platform's own model, OpenRouter, or the chat model. */
export const DecisionSource = z.enum(['typesafe', 'openrouter', 'chat']);
/** Inferred type of {@link DecisionSource}. */
export type DecisionSource = z.infer<typeof DecisionSource>;

/** Whether a tier's provider is usable now: connected and the model is offered. */
export const ModelTierStatus = z.enum(['ok', 'provider_disconnected', 'model_unavailable']);
/** Inferred type of {@link ModelTierStatus}. */
export type ModelTierStatus = z.infer<typeof ModelTierStatus>;

/** The provider and model one tier maps to. */
export const ModelTierChoice = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
});
/** Inferred type of {@link ModelTierChoice}. */
export type ModelTierChoice = z.infer<typeof ModelTierChoice>;

/** One tier as the platform returns it: its choice plus whether that choice is usable now. */
export const ModelTierRouting = ModelTierChoice.extend({ status: ModelTierStatus });
/** Inferred type of {@link ModelTierRouting}. */
export type ModelTierRouting = z.infer<typeof ModelTierRouting>;

/** The decider that picks a tier for a task; provider and model are optional. */
export const ModelDecider = z.object({
  source: DecisionSource,
  provider: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
});
/** Inferred type of {@link ModelDecider}. */
export type ModelDecider = z.infer<typeof ModelDecider>;

/** The decider as `GET` returns it: the choice plus whether it is usable now. */
export const ModelDeciderRouting = ModelDecider.extend({ status: ModelTierStatus.optional() });
/** Inferred type of {@link ModelDeciderRouting}. */
export type ModelDeciderRouting = z.infer<typeof ModelDeciderRouting>;

/**
 * The user's model routing as `GET` returns it. `decider` is null until the user chooses one.
 * A tier missing from `tiers` is unset.
 * `version` is the optimistic-concurrency version a `PUT` must echo back as `expected_version`.
 */
export const ModelRouting = z.object({
  tiers: z.partialRecord(ModelTier, ModelTierRouting),
  decider: ModelDeciderRouting.nullable(),
  allow_stronger: z.boolean(),
  version: z.number().int().min(0),
});
/** Inferred type of {@link ModelRouting}. */
export type ModelRouting = z.infer<typeof ModelRouting>;

/** Body of `PUT` for the model routing; unknown keys are rejected. */
export const PutModelRouting = z
  .object({
    tiers: z.partialRecord(ModelTier, ModelTierChoice),
    decider: ModelDecider.strict().nullable(),
    allow_stronger: z.boolean(),
    /** The `version` the client saw; a stale one is refused with 409. */
    expected_version: z.number().int().min(0),
  })
  .strict();
/** Inferred type of {@link PutModelRouting}. */
export type PutModelRouting = z.infer<typeof PutModelRouting>;

/** Whether one decision source is connected for the user. */
export const DecisionProvider = z.object({
  source: DecisionSource,
  connected: z.boolean(),
});
/** Inferred type of {@link DecisionProvider}. */
export type DecisionProvider = z.infer<typeof DecisionProvider>;

/** Response of the decision-providers call: each decision source and whether it is connected. */
export const DecisionProviders = z.object({
  providers: z.array(DecisionProvider),
});
/** Inferred type of {@link DecisionProviders}. */
export type DecisionProviders = z.infer<typeof DecisionProviders>;

/** One model a decision source offers; pricing is omitted when unknown. */
export const DecisionModel = z.object({
  source: DecisionSource,
  provider: z.string().min(1),
  model: z.string().min(1),
  display_name: z.string(),
  pricing: ModelPricing.optional(),
});
/** Inferred type of {@link DecisionModel}. */
export type DecisionModel = z.infer<typeof DecisionModel>;

/** Response of the decision-models call: the models each decision source offers. */
export const DecisionModels = z.object({
  models: z.array(DecisionModel),
});
/** Inferred type of {@link DecisionModels}. */
export type DecisionModels = z.infer<typeof DecisionModels>;
