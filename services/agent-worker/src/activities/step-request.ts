/** The model gateway request a step sends, and how it is built from the step input. */
import { MessageRole, TaskClass } from '@magnet/guard-proto';
import type { ModelMessage, RunAgentStepInput } from '@magnet/runtime-contracts';
import { toBlockInit, type BlockInit } from './block-init.js';
import type { RoutinesSnapshot } from './environment-block.js';
import { selfIdentityLine } from './prompt-context.js';
import { requestContext, taskMessages } from './prompt-parts.js';
import { reasoningIn } from './reasoning.js';
import type { ResponseBlock } from './tools.js';

/** Max tokens per call; 0 asks the model gateway for the model's own output cap. */
export const MAX_TOKENS = 0;

/** Model gateway response. */
export interface GenerateResult {
  text: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  provider?: string;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  blocks?: ResponseBlock[];
  stopReason?: string;
  /** Call cost in micro-dollars (gRPC int64 arrives as bigint); absent from older gateways. */
  costUsdMicros?: bigint | number;
  /** True when catalogue pricing was available to compute costUsdMicros. */
  pricingKnown?: boolean;
  /** True when costUsdMicros is the worker's conservative estimate for a call the gateway could not price. */
  costEstimated?: boolean;
  /** provider:model of the class default that was unavailable before this reply's provider served it. */
  fallbackFrom?: string;
}

/** Request sent to the model gateway. */
export interface GenerateRequest {
  userId: string;
  agentId: string;
  taskId: string;
  taskClass: TaskClass;
  system: string;
  provider: string;
  model: string;
  context: string;
  messages: { role: MessageRole; text: string; blocks?: BlockInit[] }[];
  maxTokens: number;
  tools: { name: string; description: string; inputSchemaJson: string }[];
  /** Reasoning effort; absent (the model's default) when the step input sets none. */
  effort?: string;
}

/** A message for the gateway; carried reasoning goes first, unchanged, ahead of the content. */
function toChatMessage(m: ModelMessage): GenerateRequest['messages'][number] {
  const role = m.role === 'assistant' ? MessageRole.ASSISTANT : MessageRole.USER;
  const reasoning = reasoningIn(m).map((value): BlockInit => ({
    block: { case: 'reasoning', value: { ...value } },
  }));
  const only = m.blocks.length === 1 ? m.blocks[0] : undefined;
  if (reasoning.length === 0 && only?.type === 'text') return { role, text: only.text };
  return { role, text: '', blocks: [...reasoning, ...m.blocks.map(toBlockInit)] };
}

function toolsOf(input: RunAgentStepInput): GenerateRequest['tools'] {
  return input.tools.map((t) => ({
    name: t.modelName,
    description: t.description,
    inputSchemaJson: JSON.stringify(t.inputSchema),
  }));
}

/**
 * Build the model request for a step. `context` holds only what stays the same for the agent
 * across tasks; the task's own context is in its user message (see prompt-parts.ts).
 * @param input - the step input.
 * @param messages - conversation so far; defaults to the resume state or the fresh context.
 * @param routines - this agent's routines read at step start; used only by a legacy resume.
 * @param toolRoundCap - the step's finite tool-round cap, when one is set; the prompt then says so.
 * @returns the gateway request.
 */
export function buildGenerateRequest(
  input: RunAgentStepInput,
  messages: ModelMessage[] = input.resume?.messages ?? taskMessages(input),
  routines?: RoutinesSnapshot,
  toolRoundCap?: number,
): GenerateRequest {
  const identity = selfIdentityLine(input.context);
  return {
    userId: input.userId,
    agentId: input.agentId,
    taskId: input.taskId,
    taskClass: input.modelClass === 'triage' ? TaskClass.TRIAGE : TaskClass.COORDINATOR,
    system: identity === '' ? input.instructions : `${identity}\n\n${input.instructions}`,
    provider: input.model?.provider ?? '',
    model: input.model?.id ?? '',
    context: requestContext(input, routines, toolRoundCap),
    messages: messages.map(toChatMessage),
    maxTokens: MAX_TOKENS,
    tools: toolsOf(input),
    ...(input.effort === undefined ? {} : { effort: input.effort }),
  };
}
