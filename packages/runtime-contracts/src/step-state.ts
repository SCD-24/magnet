/** Model conversation messages and the JSON-safe state of a suspended agent step. */
import { z } from 'zod';
import type { ControlWaitResult } from './control.js';
import { originEntrySchema, type OriginEntry } from './provenance.js';
import {
  stepCallLogEntrySchema,
  stepModelUsageSchema,
  type StepCallLogEntry,
  type StepModelUsage,
} from './task-events.js';

/** One piece of structured tool-result content: text, or a base64 image (e.g. a screenshot). */
export type ToolResultPart =
  { type: 'text'; text: string } | { type: 'image'; mediaType: string; dataBase64: string };

/** One content block of a model message (mirrors the proto ContentBlock). */
export type ModelBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | {
      type: 'tool_result';
      toolUseId: string;
      content: string;
      isError: boolean;
      /** Structured content; when present it takes precedence over `content`. */
      parts?: ToolResultPart[];
      /** Taint labels the result brings into the conversation (e.g. VM output); see the worker's taintOf. */
      taint?: string[];
      /** Where the result's content came from; display only, see provenance.ts. */
      origin?: OriginEntry[];
    };

/** One model conversation turn. */
export interface ModelMessage {
  role: 'user' | 'assistant';
  blocks: ModelBlock[];
}

/** A tool call awaiting an approval decision. */
export interface PendingToolUse {
  toolUseId: string;
  modelName: string;
  input: unknown;
  requestId: string;
  /** Set when the Guard refused a computer action because the user holds the control lock. */
  awaitControl?: boolean;
}

/** A tool_result content block. */
export type ToolResultModelBlock = Extract<ModelBlock, { type: 'tool_result' }>;

/** Model usage accumulated by a step's rounds so far (JSON-safe: plain numbers, no bigint). */
export interface StepUsage {
  model: string;
  provider: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Summed cost in micro-dollars over the rounds that reported pricing; absent when none did. */
  costUsdMicros?: number;
  /** False when any reporting round lacked catalogue pricing; absent when no round reported. */
  pricingKnown?: boolean;
  /** True when costUsdMicros includes a conservative estimate for an unpriced round. */
  costEstimated?: boolean;
  /** provider:model of the class default that was unavailable before a round was served. */
  fallbackFrom?: string;
  /** Provider calls made so far; absent in usage written before it existed. */
  calls?: number;
  /** Usage per (provider, model) so far; absent in usage written before it existed. */
  byModel?: StepModelUsage[];
  /** Per-call usage of the first calls so far; absent in usage written before it existed. */
  callLog?: StepCallLogEntry[];
  /** Calls beyond the log's cap; present only when above 0. */
  callLogDropped?: number;
}

/** JSON-serialisable state of a step suspended on approvals or agent message sends. */
export interface StepState {
  messages: ModelMessage[];
  pending: PendingToolUse[];
  /** Usage of the rounds that ran before the step suspended; seeds the resumed step's totals. */
  usage?: StepUsage;
  /** Tool results the workflow produced for the step (send_agent_message); merged on resume. */
  completed?: ToolResultModelBlock[];
  /** How the workflow's control wait ended; absent means released. */
  controlWait?: ControlWaitResult;
  /**
   * True when every label decision of the rounds before the suspension was made with the gate in
   * enforce and every input was complete. Absent (old state): the resumed step counts as incomplete.
   */
  taintComplete?: boolean;
}

/** A JSON value (what survives JSON.stringify / Temporal's JSON converter unchanged). */
export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/** Zod schema of JsonValue; rejects bigint, undefined, functions and non-finite numbers. */
export const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number().finite(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
);

const toolResultPartSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({ type: z.literal('image'), mediaType: z.string(), dataBase64: z.string() }),
]);

const toolResultBlockSchema = z.object({
  type: z.literal('tool_result'),
  toolUseId: z.string(),
  content: z.string(),
  isError: z.boolean(),
  parts: z.array(toolResultPartSchema).optional(),
  taint: z.array(z.string()).optional(),
  origin: z.array(originEntrySchema).optional(),
});

const modelBlockSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({
    type: z.literal('tool_use'),
    id: z.string(),
    name: z.string(),
    input: jsonValueSchema,
  }),
  toolResultBlockSchema,
]);

const tokenCount = z.number().int().nonnegative();

/** Zod schema of StepUsage; strict so unknown keys and bigint are rejected. */
export const stepUsageSchema = z
  .object({
    model: z.string(),
    provider: z.string(),
    inputTokens: tokenCount,
    outputTokens: tokenCount,
    cacheReadTokens: tokenCount,
    cacheWriteTokens: tokenCount,
    costUsdMicros: tokenCount.optional(),
    pricingKnown: z.boolean().optional(),
    costEstimated: z.boolean().optional(),
    fallbackFrom: z.string().optional(),
    calls: tokenCount.optional(),
    byModel: z.array(stepModelUsageSchema).optional(),
    callLog: z.array(stepCallLogEntrySchema).optional(),
    callLogDropped: tokenCount.optional(),
  })
  .strict();

/** Zod schema of StepState. */
export const stepStateSchema = z.object({
  usage: stepUsageSchema.optional(),
  messages: z.array(
    z.object({ role: z.enum(['user', 'assistant']), blocks: z.array(modelBlockSchema) }),
  ),
  pending: z.array(
    z.object({
      toolUseId: z.string(),
      modelName: z.string(),
      input: jsonValueSchema,
      requestId: z.string(),
      awaitControl: z.boolean().optional(),
    }),
  ),
  completed: z.array(toolResultBlockSchema).optional(),
  controlWait: z.enum(['released', 'held']).optional(),
  taintComplete: z.boolean().optional(),
});
