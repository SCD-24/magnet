import { z } from 'zod';
import type { OriginEntry } from './provenance.js';
import { ulid } from './ulid.js';

/** Payload of task.created. */
export interface TaskCreatedPayload {
  taskId: string;
  ownerAgentId: string;
  threadId: string;
  /** Set on a side question's task; absent otherwise. */
  side?: boolean;
}

/** Payload of task.completed. */
export interface TaskCompletedPayload {
  taskId: string;
  threadId: string;
  /** The task's agent.reply; absent when the task ended silently (a room turn with nothing to say). */
  replyEventId?: string;
}

/**
 * Machine-readable reason a task failed, so a client can pick its copy without reading `error`:
 * - `no_worker`: no agent-worker picked up the step in time (schedule-to-start timeout).
 * - `provider`: the model gateway reported the provider (or the gateway itself) unavailable,
 *   rate limited or past its deadline.
 * - `auth`: the user has no usable model connection (none connected, or it needs a new sign-in).
 * - `output_limit`: the model used its whole output allowance without producing a reply.
 * - `budget`: the agent's daily or monthly spend limit is reached.
 * - `context_too_long`: the provider refused the request because the conversation is past the
 *   model's context window (#844); a retry sends the same request, so only a shorter one helps.
 * - `unknown`: anything else.
 */
export const TASK_FAILURE_CODES = [
  'no_worker',
  'provider',
  'auth',
  'unknown',
  'output_limit',
  'budget',
  'context_too_long',
] as const;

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
  /** The model used its whole output allowance (stop reason max_tokens) without any reply text. */
  modelOutputLimit: 'ModelOutputLimit',
  /** The provider refused the request as past the model's context window (#844). */
  modelContextTooLong: 'ModelContextTooLong',
  /** The agent's daily or monthly spend limit is reached; details `{ period, limit, spent }`. */
  agentBudgetExceeded: 'AgentBudgetExceeded',
  /** A budget is set but a call could not be priced or estimated; details `{ model }`. */
  agentBudgetUnpriced: 'AgentBudgetUnpriced',
  /** The worker has no Guard connection. */
  guardNotConfigured: 'GuardNotConfigured',
  /** The agent's Guard certificate is missing. */
  missingAgentSvid: 'MissingAgentSvid',
} as const;

/** Details key holding the model gateway's Connect code name (e.g. `Unavailable`). */
export const MODEL_GATEWAY_CODE_DETAIL = 'modelGatewayCode';

/**
 * Key of the numeric HTTP status the model provider answered with. The model gateway sets it as
 * the metadata header of its ConnectError (see UPSTREAM_STATUS_HEADER), agent-worker copies it
 * into the `modelGateway` failure details under this key, and the task workflow records it as
 * task.failed `upstreamStatus`. Only the number travels, never any provider text.
 */
export const UPSTREAM_STATUS_DETAIL = 'upstreamStatus';

/** Metadata header of a model gateway ConnectError that carries the provider's HTTP status. */
export const UPSTREAM_STATUS_HEADER = 'x-magnet-upstream-status';

/**
 * Metadata header of a model gateway ConnectError whose provider refused the request as past the
 * model's context window (#844). The value is always `1`; no provider text travels with it.
 */
export const CONTEXT_TOO_LONG_HEADER = 'x-magnet-context-too-long';

/** Lowest and highest HTTP status an `upstreamStatus` may hold. */
export const UPSTREAM_STATUS_MIN = 100;
export const UPSTREAM_STATUS_MAX = 599;

/**
 * Read a provider HTTP status from an untrusted value (a header string or a details entry).
 * @param value - a number, or a string of digits only.
 * @returns the status when it is an integer from 100 to 599, else undefined.
 */
export function parseUpstreamStatus(value: unknown): number | undefined {
  const n = typeof value === 'string' && /^\d{3}$/.test(value) ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isInteger(n)) return undefined;
  return n >= UPSTREAM_STATUS_MIN && n <= UPSTREAM_STATUS_MAX ? n : undefined;
}

/** Payload of task.failed as producers write it: `code` is always set. */
export interface TaskFailedPayload {
  taskId: string;
  threadId: string;
  /** Owner agent of the failed task. */
  agentId: string;
  /** Human-readable reason (unchanged; shown when no copy exists for the code). */
  error: string;
  code: TaskFailureCode;
  /** HTTP status (100-599) the model provider answered with, when the failure came from one. */
  upstreamStatus?: number;
}

/**
 * Zod schema of a task.failed payload. `code` is optional so events written before it existed
 * still parse; treat a missing code as `unknown`. `agentId` is optional because older events
 * lack it. `upstreamStatus` is optional: only a provider failure with an HTTP status has one.
 */
export const taskFailedPayloadSchema = z.object({
  taskId: z.string(),
  threadId: z.string(),
  agentId: z.string().optional(),
  error: z.string(),
  code: taskFailureCodeSchema.optional(),
  upstreamStatus: z.number().int().min(UPSTREAM_STATUS_MIN).max(UPSTREAM_STATUS_MAX).optional(),
});

/** A parsed task.failed payload (code may be absent on older events). */
export type ParsedTaskFailedPayload = z.infer<typeof taskFailedPayloadSchema>;

/**
 * Why a task was cancelled:
 * - `user`: the user stopped it (POST /v1/tasks:cancel).
 * - `superseded`: newer work replaced it.
 * - `agent_deleted`: its agent was permanently deleted.
 */
export const TASK_CANCEL_REASONS = ['user', 'superseded', 'agent_deleted'] as const;

/** Reason a task was cancelled. */
export type TaskCancelReason = (typeof TASK_CANCEL_REASONS)[number];

/** Zod schema of a task.cancelled payload: the workflow ended the unfinished task without a reply. */
export const taskCancelledPayloadSchema = z.object({
  taskId: ulid,
  agentId: ulid,
  threadId: z.string().optional(),
  reason: z.enum(TASK_CANCEL_REASONS),
});

/** Payload of task.cancelled. */
export type TaskCancelledPayload = z.infer<typeof taskCancelledPayloadSchema>;

/** Most tasks one cancel request (POST /v1/tasks:cancel, task.cancel_requested) may name. */
export const TASK_CANCEL_MAX_TASKS = 50;

/** Zod schema of a task.cancel_requested payload: the user asked to stop these tasks. */
export const taskCancelRequestedPayloadSchema = z.object({
  taskIds: z.array(ulid).min(1).max(TASK_CANCEL_MAX_TASKS),
  reason: z.literal('user'),
});

/** Payload of task.cancel_requested. */
export type TaskCancelRequestedPayload = z.infer<typeof taskCancelRequestedPayloadSchema>;

/** Usage of one (provider, model) pair within a step's model calls (JSON-safe: plain numbers). */
export interface StepModelUsage {
  provider: string;
  model: string;
  /** Provider calls this pair served. */
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Summed cost in micro-dollars over the calls that reported pricing; absent when none did. */
  costUsdMicros?: number;
  /** False when any reporting call lacked catalogue pricing; absent when no call reported. */
  pricingKnown?: boolean;
}

const usageCount = z.number().int().nonnegative();

/** Zod schema of StepModelUsage; strict so unknown keys and bigint are rejected. */
export const stepModelUsageSchema = z
  .object({
    provider: z.string(),
    model: z.string(),
    calls: usageCount,
    inputTokens: usageCount,
    outputTokens: usageCount,
    cacheReadTokens: usageCount,
    cacheWriteTokens: usageCount,
    costUsdMicros: usageCount.optional(),
    pricingKnown: z.boolean().optional(),
  })
  .strict();

/** One model call's usage inside a step: numbers and short strings only, never prompt or reply text. */
export interface StepCallLogEntry {
  /** Round index of the call within the step; -1 for the wrap-up call. */
  round: number;
  provider: string;
  model: string;
  /** Total input tokens, including cached ones. */
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  /** Cost of the call in micro-dollars; absent when the call was not priced. */
  costUsdMicros?: number;
  pricingKnown: boolean;
  stopReason?: string;
  /** Wall-clock epoch milliseconds when the call started. */
  at: number;
  durationMs: number;
}

/** Zod schema of StepCallLogEntry; strict so unknown keys and bigint are rejected. */
export const stepCallLogEntrySchema = z
  .object({
    round: z.number().int().min(-1),
    provider: z.string(),
    model: z.string(),
    inputTokens: usageCount,
    cacheReadTokens: usageCount,
    cacheWriteTokens: usageCount,
    outputTokens: usageCount,
    costUsdMicros: usageCount.optional(),
    pricingKnown: z.boolean(),
    stopReason: z.string().optional(),
    at: usageCount,
    durationMs: usageCount,
  })
  .strict();

/** Payload of step.model_call (summary only). */
export interface StepModelCallPayload {
  /** Empty for a call made outside a task (thread compaction). */
  taskId: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  /** Provider calls the step made; absent on events written before it existed (count as 1). */
  calls?: number;
  /** Usage per (provider, model) the step's calls were served by; absent on older events. */
  byModel?: StepModelUsage[];
  /** Per-call usage of the step's first calls, in call order; absent on older events. */
  callLog?: StepCallLogEntry[];
  /** Calls beyond the log's cap that were left out of callLog; present only when above 0. */
  callLogDropped?: number;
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
  /**
   * True when the step ended silently: a room turn whose reply was the no-reply sentinel, so no
   * agent turn or agent.reply was written. A retried step finds it and stays silent. Absent otherwise.
   */
  silent?: true;
  /** True for a side question's step, which writes no turns; absent otherwise. */
  side?: true;
  /** The agent.reply of a side question's step (what a retry finds); absent otherwise and when silent. */
  replyEventId?: string;
  /**
   * Character counts of the parts of the attempt's first request (characters, not tokens);
   * absent when the step did not measure it and on older events.
   */
  promptSize?: {
    systemChars: number;
    stableContextChars: number;
    volatileContextChars: number;
    /** Tool names, descriptions and input schemas as sent. */
    toolChars: number;
    /** Message text, tool inputs and tool results, without the task context; images not counted. */
    historyChars: number;
    toolCount: number;
  };
  /** True when the step ran out of tool rounds and ended with the wrap-up call; absent otherwise. */
  endedAtToolCap?: true;
}

/** `via` of an agent.reply that the rooms tool's post action wrote. */
export const AGENT_REPLY_VIA_ROOM_POST = 'room_post';

/**
 * `via` of an agent.reply that is the delivered copy of a routine run's result, posted where the
 * routine delivers (the user's chat or a room). It never wakes other agents.
 */
export const AGENT_REPLY_VIA_ROUTINE_DELIVERY = 'routine_delivery';

/**
 * `via` of an agent.reply that is the runtime's budget notice for a work item (ADR 0003): a fixed
 * text written by agent-runtime as the item's owner, with no task. It never wakes other agents and
 * is not any task's answer.
 */
export const AGENT_REPLY_VIA_WORK_ITEM_NOTICE = 'work_item_notice';

/** Which cap a work-item budget notice reports. */
export const WORK_ITEM_NOTICE_SCOPES = ['item', 'recipient'] as const;

/** The kind of cap a work-item budget notice reports: `item` or `recipient`. */
export type WorkItemNoticeScope = (typeof WORK_ITEM_NOTICE_SCOPES)[number];

/** Longest `noticeKey` the notice carries. */
export const WORK_ITEM_NOTICE_KEY_MAX = 128;

/**
 * The `notice` object of a work_item_notice agent.reply: ids, a scope and counts, never text an
 * agent wrote. `noticeKey` names what the notice is about (item and scope, and the recipient for a
 * recipient cap) so the runtime writes it once per window.
 */
export const workItemNoticeSchema = z.strictObject({
  itemId: ulid,
  scope: z.enum(WORK_ITEM_NOTICE_SCOPES),
  noticeKey: z.string().min(1).max(WORK_ITEM_NOTICE_KEY_MAX),
  counts: z.strictObject({
    item: z.number().int().min(0),
    itemLimit: z.number().int().min(1),
    recipient: z.number().int().min(0),
    recipientLimit: z.number().int().min(1),
    windowHours: z.number().int().min(1),
  }),
});

/** The `notice` object of a work_item_notice agent.reply. */
export type WorkItemNotice = z.infer<typeof workItemNoticeSchema>;

/**
 * Payload of a work_item_notice agent.reply. It has no taskId: no task wrote it, so no task is
 * answered or closed by it. The schema is strict: a key it does not name fails the parse.
 */
export const workItemNoticeReplyPayloadSchema = z.strictObject({
  threadId: ulid,
  agentId: ulid,
  text: z.string().min(1),
  via: z.literal(AGENT_REPLY_VIA_WORK_ITEM_NOTICE),
  notice: workItemNoticeSchema,
});

/** Payload of a work_item_notice agent.reply. */
export type WorkItemNoticeReplyPayload = z.infer<typeof workItemNoticeReplyPayloadSchema>;

/** Payload of agent.reply. */
export interface AgentReplyPayload {
  taskId: string;
  threadId: string;
  agentId: string;
  text: string;
  /** Guard taint labels of the replying round (e.g. ["web"]); absent on old events = []. */
  taint?: string[];
  /** Where the replying round read its content; display only, absent on old events. */
  origin?: OriginEntry[];
  /** Set on the answer to a side question: it wakes nobody; absent otherwise. */
  side?: boolean;
  /**
   * Set on a message a task posted to a room on its way: it is shown and routed in the room, but
   * it is not the task's answer and does not end the task. Absent on a task's own reply.
   * `routine_delivery` marks the delivered copy of a routine run's result. `work_item_notice`
   * marks a runtime budget notice, whose payload is WorkItemNoticeReplyPayload (no taskId).
   */
  via?:
    | typeof AGENT_REPLY_VIA_ROOM_POST
    | typeof AGENT_REPLY_VIA_ROUTINE_DELIVERY
    | typeof AGENT_REPLY_VIA_WORK_ITEM_NOTICE;
  /**
   * Set with via `routine_delivery`: the routine that produced the copy, the thread its run
   * replied in, and that run's own agent.reply event. Absent otherwise.
   */
  routine?: { id: string; name: string; runThreadId: string; replyEventId: string };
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
export type RoutineRunSkipReason = 'overlap' | 'cap_routine' | 'cap_user' | 'ended';

/** Payload of routine.run.skipped (a routine fire dropped by its overlap policy). */
export interface RoutineRunSkippedPayload {
  routineId: string;
  reason: RoutineRunSkipReason;
  /** The event that would have fired an event routine (idempotency key of the skip). */
  matchedEventId?: string;
}
