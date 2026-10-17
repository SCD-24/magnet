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

/** Payload of task.failed. */
export interface TaskFailedPayload {
  taskId: string;
  threadId: string;
  error: string;
}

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
