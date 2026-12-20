import { z } from 'zod';
import type { ControlWaitResult } from './control.js';
import { originEntrySchema, type OriginEntry } from './provenance.js';
import {
  stepCallLogEntrySchema,
  stepModelUsageSchema,
  type StepCallLogEntry,
  type StepModelUsage,
} from './task-events.js';

export type ToolResultPart =
  { type: 'text'; text: string } | { type: 'image'; mediaType: string; dataBase64: string };

export type ModelBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | {
      type: 'tool_result';
      toolUseId: string;
      content: string;
      isError: boolean;
      parts?: ToolResultPart[];
      taint?: string[];
      origin?: OriginEntry[];
    };

export interface ModelMessage {
  role: 'user' | 'assistant';
  blocks: ModelBlock[];
}

export interface PendingToolUse {
  toolUseId: string;
  modelName: string;
  input: unknown;
  requestId: string;
  awaitControl?: boolean;
}

export type ToolResultModelBlock = Extract<ModelBlock, { type: 'tool_result' }>;

export interface StepUsage {
  model: string;
  provider: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsdMicros?: number;
  pricingKnown?: boolean;
  costEstimated?: boolean;
  fallbackFrom?: string;
  calls?: number;
  byModel?: StepModelUsage[];
  callLog?: StepCallLogEntry[];
  callLogDropped?: number;
}

export interface StepState {
  messages: ModelMessage[];
  pending: PendingToolUse[];
  usage?: StepUsage;
  completed?: ToolResultModelBlock[];
  controlWait?: ControlWaitResult;
  taintComplete?: boolean;
}

export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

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
