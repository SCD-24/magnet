import { z } from 'zod';
import { ModelPricing } from './model-selection.js';

export const ModelTier = z.enum(['fast', 'balanced', 'deep']);
export type ModelTier = z.infer<typeof ModelTier>;

export const DecisionSource = z.enum(['typesafe', 'openrouter', 'chat']);
export type DecisionSource = z.infer<typeof DecisionSource>;

export const ModelTierStatus = z.enum(['ok', 'provider_disconnected', 'model_unavailable']);
export type ModelTierStatus = z.infer<typeof ModelTierStatus>;

export const ModelTierChoice = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
});
export type ModelTierChoice = z.infer<typeof ModelTierChoice>;

export const ModelTierRouting = ModelTierChoice.extend({ status: ModelTierStatus });
export type ModelTierRouting = z.infer<typeof ModelTierRouting>;

export const ModelDecider = z.object({
  source: DecisionSource,
  provider: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
});
export type ModelDecider = z.infer<typeof ModelDecider>;

export const ModelDeciderRouting = ModelDecider.extend({ status: ModelTierStatus.optional() });
export type ModelDeciderRouting = z.infer<typeof ModelDeciderRouting>;

export const ModelRouting = z.object({
  tiers: z.partialRecord(ModelTier, ModelTierRouting),
  decider: ModelDeciderRouting.nullable(),
  allow_stronger: z.boolean(),
  version: z.number().int().min(0),
});
export type ModelRouting = z.infer<typeof ModelRouting>;

export const PutModelRouting = z
  .object({
    tiers: z.partialRecord(ModelTier, ModelTierChoice),
    decider: ModelDecider.strict().nullable(),
    allow_stronger: z.boolean(),
    expected_version: z.number().int().min(0),
  })
  .strict();
export type PutModelRouting = z.infer<typeof PutModelRouting>;

export const DecisionProvider = z.object({
  source: DecisionSource,
  connected: z.boolean(),
});
export type DecisionProvider = z.infer<typeof DecisionProvider>;

export const DecisionProviders = z.object({
  providers: z.array(DecisionProvider),
});
export type DecisionProviders = z.infer<typeof DecisionProviders>;

export const DecisionModel = z.object({
  source: DecisionSource,
  provider: z.string().min(1),
  model: z.string().min(1),
  display_name: z.string(),
  pricing: ModelPricing.optional(),
});
export type DecisionModel = z.infer<typeof DecisionModel>;

export const DecisionModels = z.object({
  models: z.array(DecisionModel),
});
export type DecisionModels = z.infer<typeof DecisionModels>;
