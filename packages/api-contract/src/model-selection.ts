import { z } from 'zod';

/** Task classes a model can be the default for. */
export const TaskClass = z.enum(['coordinator', 'triage']);
/** Inferred type of {@link TaskClass}. */
export type TaskClass = z.infer<typeof TaskClass>;

/** One selectable model offered by a provider. */
export const ModelOption = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  display_name: z.string(),
  default_for: z.array(TaskClass),
});
/** Inferred type of {@link ModelOption}. */
export type ModelOption = z.infer<typeof ModelOption>;

/** Response body of the list-models call. */
export const ListModelsResponse = z.object({ models: z.array(ModelOption) });
/** Inferred type of {@link ListModelsResponse}. */
export type ListModelsResponse = z.infer<typeof ListModelsResponse>;

/** Request body for PUT /v1/agents/{id}/model; empty provider and model unpins. */
export const SetAgentModelRequest = z
  .object({
    provider: z.string(),
    model: z.string(),
    expected_version: z.number().int().nonnegative(),
  })
  .superRefine((value, ctx) => {
    if ((value.provider === '') !== (value.model === '')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'provider and model must both be set or both be empty',
      });
    }
  });
/** Inferred type of {@link SetAgentModelRequest}. */
export type SetAgentModelRequest = z.infer<typeof SetAgentModelRequest>;

/** Agent as returned after a model selection change. */
export const Agent = z.object({
  model_provider: z.string(),
  model_id: z.string(),
  version: z.number().int().nonnegative(),
});
/** Inferred type of {@link Agent}. */
export type Agent = z.infer<typeof Agent>;

/** Generic error body (400, 403, 404, 503). */
export const ErrorBody = z.object({ code: z.string().min(1), message: z.string() });
/** Inferred type of {@link ErrorBody}. */
export type ErrorBody = z.infer<typeof ErrorBody>;

/** Eval-gate error codes; mirrors agent-registry evalStatusFor. */
export const EvalGateError = z.enum(['eval_required', 'eval_failed']);
/** Inferred type of {@link EvalGateError}. */
export type EvalGateError = z.infer<typeof EvalGateError>;

/**
 * 409 body: the selection was stale; carries the current agent.
 * Code must not be an eval code. Strict.
 */
export const StaleModelSelectionBody = ErrorBody.extend({
  code: z
    .string()
    .min(1)
    .refine((c) => !EvalGateError.safeParse(c).success, {
      message: '409 must not carry an eval code',
    }),
  agent: Agent,
}).strict();
/** Inferred type of {@link StaleModelSelectionBody}. */
export type StaleModelSelectionBody = z.infer<typeof StaleModelSelectionBody>;

/** 422 body: eval gate rejected the save (rolled back); no agent body. Strict. */
export const SetModelEvalGateBody = z.object({ error: EvalGateError }).strict();
/** Inferred type of {@link SetModelEvalGateBody}. */
export type SetModelEvalGateBody = z.infer<typeof SetModelEvalGateBody>;
