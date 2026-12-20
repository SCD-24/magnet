import { z } from 'zod';
import type { OriginEntry } from './provenance.js';
import { ulid } from './ulid.js';
import { AGENT_REPLY_VIA_WORK_ITEM_NOTICE } from './work-item-notice.js';

export interface TaskCreatedPayload {
  taskId: string;
  ownerAgentId: string;
  threadId: string;
  side?: boolean;
}

export interface TaskCompletedPayload {
  taskId: string;
  threadId: string;
  replyEventId?: string;
}

export const TASK_FAILURE_CODES = [
  'no_worker',
  'provider',
  'auth',
  'unknown',
  'output_limit',
  'budget',
  'context_too_long',
  'too_many_tools',
] as const;

export const taskFailureCodeSchema = z.enum(TASK_FAILURE_CODES);

export type TaskFailureCode = (typeof TASK_FAILURE_CODES)[number];

export const WORKER_FAILURE_TYPES = {
  modelProviderNotConnected: 'ModelProviderNotConnected',
  modelGateway: 'ModelGatewayError',
  modelOutputLimit: 'ModelOutputLimit',
  modelContextTooLong: 'ModelContextTooLong',
  tooManyTools: 'TooManyTools',
  agentBudgetExceeded: 'AgentBudgetExceeded',
  agentBudgetUnpriced: 'AgentBudgetUnpriced',
  guardNotConfigured: 'GuardNotConfigured',
  missingAgentSvid: 'MissingAgentSvid',
} as const;

export const MODEL_GATEWAY_CODE_DETAIL = 'modelGatewayCode';

export const UPSTREAM_STATUS_DETAIL = 'upstreamStatus';

export const UPSTREAM_STATUS_HEADER = 'x-magnet-upstream-status';

export const CONTEXT_TOO_LONG_HEADER = 'x-magnet-context-too-long';

export const UPSTREAM_STATUS_MIN = 100;
export const UPSTREAM_STATUS_MAX = 599;

export function parseUpstreamStatus(value: unknown): number | undefined {
  const n = typeof value === 'string' && /^\d{3}$/.test(value) ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isInteger(n)) return undefined;
  return n >= UPSTREAM_STATUS_MIN && n <= UPSTREAM_STATUS_MAX ? n : undefined;
}

export interface TaskFailedPayload {
  taskId: string;
  threadId: string;
  agentId: string;
  error: string;
  code: TaskFailureCode;
  upstreamStatus?: number;
}

export const taskFailedPayloadSchema = z.object({
  taskId: z.string(),
  threadId: z.string(),
  agentId: z.string().optional(),
  error: z.string(),
  code: taskFailureCodeSchema.optional(),
  upstreamStatus: z.number().int().min(UPSTREAM_STATUS_MIN).max(UPSTREAM_STATUS_MAX).optional(),
});

export type ParsedTaskFailedPayload = z.infer<typeof taskFailedPayloadSchema>;

export const TASK_CANCEL_REASONS = [
  'user',
  'superseded',
  'agent_deleted',
  'parent_cancelled',
] as const;

export type TaskCancelReason = (typeof TASK_CANCEL_REASONS)[number];

export const taskCancelledPayloadSchema = z.object({
  taskId: ulid,
  agentId: ulid,
  threadId: z.string().optional(),
  reason: z.enum(TASK_CANCEL_REASONS),
});

export type TaskCancelledPayload = z.infer<typeof taskCancelledPayloadSchema>;

export const TASK_CANCEL_MAX_TASKS = 50;

export const taskCancelRequestedPayloadSchema = z.object({
  taskIds: z.array(ulid).min(1).max(TASK_CANCEL_MAX_TASKS),
  reason: z.literal('user'),
});

export type TaskCancelRequestedPayload = z.infer<typeof taskCancelRequestedPayloadSchema>;

export interface StepModelUsage {
  provider: string;
  model: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsdMicros?: number;
  pricingKnown?: boolean;
}

const usageCount = z.number().int().nonnegative();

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

export interface StepCallLogEntry {
  round: number;
  provider: string;
  model: string;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  costUsdMicros?: number;
  pricingKnown: boolean;
  stopReason?: string;
  at: number;
  durationMs: number;
  layers?: StepCallLayers;
  firstChangedLayer?: StepFirstChangedLayer;
}

export interface StepCallLayers {
  tools: string;
  system: string;
  context: string;
  messages: string;
}

export const STEP_FIRST_CHANGED_LAYERS = [
  'none',
  'tools',
  'system',
  'context',
  'messages',
] as const;
export type StepFirstChangedLayer = (typeof STEP_FIRST_CHANGED_LAYERS)[number];

const layerHash = z.string().regex(/^[0-9a-f]{16}$/);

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
    layers: z
      .object({ tools: layerHash, system: layerHash, context: layerHash, messages: layerHash })
      .strict()
      .optional(),
    firstChangedLayer: z.enum(STEP_FIRST_CHANGED_LAYERS).optional(),
  })
  .strict();

export interface StepModelCallPayload {
  taskId: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  calls?: number;
  byModel?: StepModelUsage[];
  callLog?: StepCallLogEntry[];
  callLogDropped?: number;
  costUsdMicros?: number;
  pricingKnown?: boolean;
  costEstimated?: boolean;
  fallbackFrom?: string;
  silent?: true;
  side?: true;
  replyEventId?: string;
  promptSize?: {
    systemChars: number;
    stableContextChars: number;
    volatileContextChars: number;
    toolChars: number;
    historyChars: number;
    toolCount: number;
  };
  endedAtToolCap?: true;
}

export const AGENT_REPLY_VIA_ROOM_POST = 'room_post';

export const AGENT_REPLY_VIA_ROUTINE_DELIVERY = 'routine_delivery';

export interface AgentReplyPayload {
  taskId: string;
  threadId: string;
  agentId: string;
  text: string;
  taint?: string[];
  origin?: OriginEntry[];
  side?: boolean;
  via?:
    | typeof AGENT_REPLY_VIA_ROOM_POST
    | typeof AGENT_REPLY_VIA_ROUTINE_DELIVERY
    | typeof AGENT_REPLY_VIA_WORK_ITEM_NOTICE;
  routine?: { id: string; name: string; runThreadId: string; replyEventId: string };
}

export interface TriggerFiredPayload {
  triggerId: string;
  agentId: string;
  kind: 'schedule' | 'event';
  definitionVersion: number;
  matchedEventId?: string;
  taskId: string;
  routineId?: string;
}

export type RoutineRunSkipReason = 'overlap' | 'cap_routine' | 'cap_user' | 'ended';

export interface RoutineRunSkippedPayload {
  routineId: string;
  reason: RoutineRunSkipReason;
  matchedEventId?: string;
}
