import { z } from 'zod';

/** Payload of task.created. */
export interface TaskCreatedPayload {
  taskId: string;
  ownerAgentId: string;
  threadId: string;
}

/** Payload of task.completed. */
export interface TaskCompletedPayload {
  taskId: string;
  threadId: string;
  replyEventId: string;
}

/**
 * Machine-readable reason a task failed, so a client can pick its copy without reading `error`:
 * - `no_worker`: no agent-worker picked up the step in time (schedule-to-start timeout).
 * - `provider`: the model gateway reported the provider (or the gateway itself) unavailable,
 *   rate limited or past its deadline.
 * - `auth`: the user has no usable model connection (none connected, or it needs a new sign-in).
 * - `unknown`: anything else.
 */
export const TASK_FAILURE_CODES = ['no_worker', 'provider', 'auth', 'unknown'] as const;

/** Zod schema of a task.failed reason code. */
export const taskFailureCodeSchema = z.enum(TASK_FAILURE_CODES);

/** Machine-readable reason a task failed. */
export type TaskFailureCode = (typeof TASK_FAILURE_CODES)[number];

/**
 * Temporal ApplicationFailure types agent-worker throws that the task workflow classifies.
 * `modelGateway` carries a details entry `{ [MODEL_GATEWAY_CODE_DETAIL]: <Connect code name> }`.
 */
export const WORKER_FAILURE_TYPES = {
  /** The model gateway answered FailedPrecondition: no usable provider connection. */
  modelProviderNotConnected: 'ModelProviderNotConnected',
  /** Any other model gateway error; the Connect code name rides in the failure details. */
  modelGateway: 'ModelGatewayError',
  /** The agent's daily or monthly spend limit is reached; details `{ period, limit, spent }`. */
  agentBudgetExceeded: 'AgentBudgetExceeded',
  /** A budget is set but a call could not be priced or estimated; details `{ model }`. */
  agentBudgetUnpriced: 'AgentBudgetUnpriced',
} as const;

/** Details key holding the model gateway's Connect code name (e.g. `Unavailable`). */
export const MODEL_GATEWAY_CODE_DETAIL = 'modelGatewayCode';

/** Payload of task.failed as producers write it: `code` is always set. */
export interface TaskFailedPayload {
  taskId: string;
  threadId: string;
  /** Human-readable reason (unchanged; shown when no copy exists for the code). */
  error: string;
  code: TaskFailureCode;
}

/**
 * Zod schema of a task.failed payload. `code` is optional so events written before it existed
 * still parse; treat a missing code as `unknown`.
 */
export const taskFailedPayloadSchema = z.object({
  taskId: z.string(),
  threadId: z.string(),
  error: z.string(),
  code: taskFailureCodeSchema.optional(),
});

/** A parsed task.failed payload (code may be absent on older events). */
export type ParsedTaskFailedPayload = z.infer<typeof taskFailedPayloadSchema>;

/** Payload of step.model_call (summary only). */
export interface StepModelCallPayload {
  taskId: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  /** Cost of the step's model calls in micro-dollars (USD x 1e6) from catalogue pricing. */
  costUsdMicros?: number;
  /** True when catalogue pricing was known for every call; false means costUsdMicros is a floor. */
  pricingKnown?: boolean;
  /**
   * True when costUsdMicros includes a conservative estimate (a call the catalogue could not
   * price, counted against a budget at the highest known per-token price); absent otherwise.
   */
  costEstimated?: boolean;
  /** provider:model of the class default that was unavailable before the serving provider took over; absent when no failover happened. */
  fallbackFrom?: string;
}

/** Payload of agent.reply. */
export interface AgentReplyPayload {
  taskId: string;
  threadId: string;
  agentId: string;
  text: string;
}

/** Payload of trigger.fired. */
export interface TriggerFiredPayload {
  triggerId: string;
  agentId: string;
  kind: 'schedule' | 'event';
  definitionVersion: number;
  matchedEventId?: string;
  taskId: string;
  /** Set when the trigger belongs to a routine. */
  routineId?: string;
}

/** Why a routine run was skipped. */
export type RoutineRunSkipReason = 'overlap' | 'cap_routine' | 'cap_user';

/** Payload of routine.run.skipped (a routine fire dropped by its overlap policy). */
export interface RoutineRunSkippedPayload {
  routineId: string;
  reason: RoutineRunSkipReason;
  /** The event that would have fired an event routine (idempotency key of the skip). */
  matchedEventId?: string;
}
