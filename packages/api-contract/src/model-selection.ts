import { EFFORT_LEVELS } from '@magnet/runtime-contracts';
import { z } from 'zod';
import { Zod3Int } from './errors.js';

export const TaskClass = z.enum(['COORDINATOR', 'TRIAGE']);
export type TaskClass = z.infer<typeof TaskClass>;

export const ModelPricing = z.object({
  input_per_million: z.number().min(0),
  output_per_million: z.number().min(0),
});
export type ModelPricing = z.infer<typeof ModelPricing>;

export const AgentEffort = z.enum(EFFORT_LEVELS);
export type AgentEffort = z.infer<typeof AgentEffort>;

export const ModelOption = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  display_name: z.string(),
  default_for: z.array(TaskClass),
  context_length: z.number().int().min(1).optional(),
  pricing: ModelPricing.optional(),
  supports_effort: z.boolean().optional(),
});
export type ModelOption = z.infer<typeof ModelOption>;

export const ListModelsResponse = z.object({
  models: z.array(ModelOption),
  degraded: z.boolean().optional(),
});
export type ListModelsResponse = z.infer<typeof ListModelsResponse>;

const MODEL_NAME_MAX = 256;

export const SetAgentModelFields = z.object({
  provider: z.string(),
  model: z.string().max(MODEL_NAME_MAX),
  expected_version: Zod3Int.min(1),
  acknowledge: z.boolean().optional(),
});

export const SetAgentModelRequest = SetAgentModelFields.superRefine((value, ctx) => {
  if ((value.provider === '') !== (value.model === '')) {
    ctx.addIssue({
      code: 'custom',
      message: 'provider and model must both be set or both be empty',
    });
  }
});
export type SetAgentModelRequest = z.infer<typeof SetAgentModelRequest>;

export const SetAgentEffort = z
  .object({ effort: AgentEffort.nullable(), expected_version: Zod3Int.min(1) })
  .strict();
export type SetAgentEffort = z.infer<typeof SetAgentEffort>;

export const Agent = z.object({
  id: z.string(),
  handle: z.string(),
  status: z.string(),
  title: z.string(),
  description: z.string(),
  instructions: z.string(),
  modelClass: z.string(),
  version: z.number().int().min(1).nullable(),
  model_provider: z.string().min(1).nullable(),
  model_id: z.string().min(1).nullable(),
  effort: AgentEffort.nullable().optional(),
});
export type Agent = z.infer<typeof Agent>;

export const EffectiveModelSource = z.enum(['agent', 'default']);
export type EffectiveModelSource = z.infer<typeof EffectiveModelSource>;

export const EffectiveModelStatus = z.enum([
  'ok',
  'provider_not_connected',
  'provider_needs_reauth',
  'model_not_allowed',
]);
export type EffectiveModelStatus = z.infer<typeof EffectiveModelStatus>;

export const EffectiveModel = z.object({
  provider: z.string(),
  model: z.string(),
  source: EffectiveModelSource,
  status: EffectiveModelStatus,
});
export type EffectiveModel = z.infer<typeof EffectiveModel>;

export const AgentDetail = Agent.extend({ effective_model: EffectiveModel.nullable() });
export type AgentDetail = z.infer<typeof AgentDetail>;

export const ErrorBody = z.object({ code: z.string().min(1), message: z.string() });
export type ErrorBody = z.infer<typeof ErrorBody>;

export const StaleModelSelectionBody = ErrorBody.extend({
  code: z.literal('version_conflict'),
  agent: Agent,
}).strict();
export type StaleModelSelectionBody = z.infer<typeof StaleModelSelectionBody>;

export const AgentReadFailedBody = z
  .object({ code: z.literal('agent_read_failed'), message: z.string() })
  .strict();
export type AgentReadFailedBody = z.infer<typeof AgentReadFailedBody>;
