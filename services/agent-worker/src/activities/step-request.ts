import { MessageRole, TaskClass } from '@magnet/guard-proto';
import type { ModelMessage, RunAgentStepInput } from '@magnet/runtime-contracts';
import { toBlockInit, type BlockInit } from './block-init.js';
import type { RoutinesSnapshot } from './environment-block.js';
import { sharedBaseBlock } from './prompt-base.js';
import { profileBlock, requestContext, taskMessages } from './prompt-parts.js';
import { reasoningIn } from './reasoning.js';
import type { ResponseBlock } from './tools.js';

export const MAX_TOKENS = 0;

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
  costUsdMicros?: bigint | number;
  pricingKnown?: boolean;
  costEstimated?: boolean;
  fallbackFrom?: string;
}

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
  effort?: string;
}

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

export function buildGenerateRequest(
  input: RunAgentStepInput,
  messages: ModelMessage[] = input.resume?.messages ?? taskMessages(input),
  routines?: RoutinesSnapshot,
  toolRoundCap?: number,
): GenerateRequest {
  return {
    userId: input.userId,
    agentId: input.agentId,
    taskId: input.taskId,
    taskClass: input.modelClass === 'triage' ? TaskClass.TRIAGE : TaskClass.COORDINATOR,
    system: sharedBaseBlock(input.tools),
    provider: input.model?.provider ?? '',
    model: input.model?.id ?? '',
    context: [profileBlock(input), requestContext(input, routines, toolRoundCap)]
      .filter((part) => part !== '')
      .join('\n\n'),
    messages: messages.map(toChatMessage),
    maxTokens: MAX_TOKENS,
    tools: toolsOf(input),
    ...(input.effort === undefined ? {} : { effort: input.effort }),
  };
}
