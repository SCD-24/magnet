import { z } from 'zod';

/** Task classes a model can be the default for. */
export const TaskClass = z.enum(['COORDINATOR', 'TRIAGE']);
/** Inferred type of {@link TaskClass}. */
export type TaskClass = z.infer<typeof TaskClass>;

/** List pricing in USD per 1M tokens. */
export const ModelPricing = z.object({
  input_per_million: z.number().min(0),
  output_per_million: z.number().min(0),
});
/** Inferred type of {@link ModelPricing}. */
export type ModelPricing = z.infer<typeof ModelPricing>;

/** One selectable model offered by a provider; context_length and pricing are omitted when unknown. */
export const ModelOption = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  display_name: z.string(),
  default_for: z.array(TaskClass),
  context_length: z.number().int().min(1).optional(),
  pricing: ModelPricing.optional(),
});
/** Inferred type of {@link ModelOption}. */
export type ModelOption = z.infer<typeof ModelOption>;

/** Response body of the list-models call; `degraded` is true when the catalogue is a fallback. */
export const ListModelsResponse = z.object({
  models: z.array(ModelOption),
  degraded: z.boolean().optional(),
});
/** Inferred type of {@link ListModelsResponse}. */
export type ListModelsResponse = z.infer<typeof ListModelsResponse>;

/**
 * Maximum model name length. Not exported: the main entry exports only zod schemas, so
 * servers read the bound from `SetAgentModelFields.shape.model`.
 */
const MODEL_NAME_MAX = 256;

/**
 * Unrefined request fields for PUT /v1/agents/{id}/model; servers may extend them.
 * `model` is at most 256 characters; `expected_version` is an integer >= 1.
 */
export const SetAgentModelFields = z.object({
  provider: z.string(),
  model: z.string().max(MODEL_NAME_MAX),
  expected_version: z.number().int().min(1),
  acknowledge: z.boolean().optional(),
});

/** Request body for PUT /v1/agents/{id}/model; empty provider and model unpins. */
export const SetAgentModelRequest = SetAgentModelFields.superRefine((value, ctx) => {
  if ((value.provider === '') !== (value.model === '')) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'provider and model must both be set or both be empty',
    });
  }
});
/** Inferred type of {@link SetAgentModelRequest}. */
export type SetAgentModelRequest = z.infer<typeof SetAgentModelRequest>;

/**
 * Agent as the platform API returns it; unpinned or unversioned fields are null. `title`,
 * `description` and `instructions` are the active definition's name, description and
 * instructions (empty strings when absent).
 */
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
});
/** Inferred type of {@link Agent}. */
export type Agent = z.infer<typeof Agent>;

/** Where an effective model comes from: the agent's pinned model or the task-class default. */
export const EffectiveModelSource = z.enum(['agent', 'default']);
/** Inferred type of {@link EffectiveModelSource}. */
export type EffectiveModelSource = z.infer<typeof EffectiveModelSource>;

/** Whether an effective model can be used by the owner right now. */
export const EffectiveModelStatus = z.enum([
  'ok',
  'provider_not_connected',
  'provider_needs_reauth',
  'model_not_allowed',
]);
/** Inferred type of {@link EffectiveModelStatus}. */
export type EffectiveModelStatus = z.infer<typeof EffectiveModelStatus>;

/**
 * The model the gateway would use for an agent. When `status` is not `ok` and the agent has no
 * pinned model, `provider` and `model` are empty strings (nothing could be resolved).
 */
export const EffectiveModel = z.object({
  provider: z.string(),
  model: z.string(),
  source: EffectiveModelSource,
  status: EffectiveModelStatus,
});
/** Inferred type of {@link EffectiveModel}. */
export type EffectiveModel = z.infer<typeof EffectiveModel>;

/**
 * Agent as GET /v1/agents/{id} returns it: the {@link Agent} plus `effective_model`, which is
 * null when the model gateway could not be asked (the read still succeeds).
 */
export const AgentDetail = Agent.extend({ effective_model: EffectiveModel.nullable() });
/** Inferred type of {@link AgentDetail}. */
export type AgentDetail = z.infer<typeof AgentDetail>;

/** Generic error body (400, 403, 404, 503). */
export const ErrorBody = z.object({ code: z.string().min(1), message: z.string() });
/** Inferred type of {@link ErrorBody}. */
export type ErrorBody = z.infer<typeof ErrorBody>;

/** Eval-gate error codes; mirrors agent-registry evalStatusFor. */
export const EvalGateError = z.enum(['eval_required', 'eval_failed']);
/** Inferred type of {@link EvalGateError}. */
export type EvalGateError = z.infer<typeof EvalGateError>;

/** 409 body: the selection was stale; carries the current agent. Strict. */
export const StaleModelSelectionBody = ErrorBody.extend({
  code: z.literal('version_conflict'),
  agent: Agent,
}).strict();
/** Inferred type of {@link StaleModelSelectionBody}. */
export type StaleModelSelectionBody = z.infer<typeof StaleModelSelectionBody>;

/** 502 body: the save committed but the agent could not be read back. Strict. */
export const AgentReadFailedBody = z
  .object({ code: z.literal('agent_read_failed'), message: z.string() })
  .strict();
/** Inferred type of {@link AgentReadFailedBody}. */
export type AgentReadFailedBody = z.infer<typeof AgentReadFailedBody>;

/** 422 body: eval gate rejected the save (rolled back); no agent body. Strict. */
export const SetModelEvalGateBody = z.object({ code: EvalGateError, message: z.string() }).strict();
/** Inferred type of {@link SetModelEvalGateBody}. */
export type SetModelEvalGateBody = z.infer<typeof SetModelEvalGateBody>;
