import { ANTHROPIC_THINKING_BUDGET, anthropicEffortMode } from '../model-capabilities.js';
import type { Effort, NeutralMessage, ReasoningParam, ReasoningReply } from './types.js';

export type ThinkingParam =
  | { type: 'thinking'; thinking: string; signature: string }
  | { type: 'redacted_thinking'; data: string };

export interface AnthropicEffortParams {
  max_tokens: number;
  thinking?: { type: 'enabled'; budget_tokens: number };
  output_config?: { effort: Effort };
}

interface RawBlock {
  type: string;
  thinking?: string;
  signature?: string;
  data?: string;
}

export function toReasoningReply(b: RawBlock): ReasoningReply | undefined {
  if (b.type === 'thinking' && typeof b.signature === 'string') {
    const opaque_state = JSON.stringify({ signature: b.signature });
    return { type: 'reasoning', text: b.thinking ?? '', opaque_state };
  }
  if (b.type === 'redacted_thinking' && typeof b.data === 'string') {
    return { type: 'reasoning', text: '', opaque_state: JSON.stringify({ data: b.data }) };
  }
  return undefined;
}

function parseState(raw: string): Record<string, unknown> | undefined {
  try {
    const v: unknown = JSON.parse(raw);
    return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export function toThinkingParam(b: ReasoningParam): ThinkingParam | undefined {
  const state = parseState(b.opaque_state);
  if (typeof state?.data === 'string') return { type: 'redacted_thinking', data: state.data };
  if (typeof state?.signature === 'string') {
    return { type: 'thinking', thinking: b.text, signature: state.signature };
  }
  return undefined;
}

function toolTurnWithoutThinking(messages: NeutralMessage[]): boolean {
  const last = [...messages].reverse().find((m) => m.role === 'assistant');
  if (last === undefined || typeof last.content === 'string') return false;
  const blocks = last.content;
  const thinks = blocks.some((b) => b.type === 'reasoning' && toThinkingParam(b) !== undefined);
  return !thinks && blocks.some((b) => b.type === 'tool_use');
}

const MIN_THINKING_BUDGET = 1024;

export function anthropicEffortParams(
  model: string,
  maxTokens: number,
  effort: Effort | undefined,
  messages: NeutralMessage[] = [],
  modelMax?: number,
): AnthropicEffortParams {
  const mode = effort === undefined ? undefined : anthropicEffortMode(model);
  if (effort === undefined || mode === undefined) return { max_tokens: maxTokens };
  if (mode === 'effort') return { max_tokens: maxTokens, output_config: { effort } };
  if (toolTurnWithoutThinking(messages)) return { max_tokens: maxTokens };
  const budget = ANTHROPIC_THINKING_BUDGET[effort];
  const rawMax = maxTokens > budget ? maxTokens : budget + maxTokens;
  const max_tokens = modelMax === undefined ? rawMax : Math.min(rawMax, modelMax);
  const cappedBudget = Math.min(budget, max_tokens - 1);
  if (cappedBudget < MIN_THINKING_BUDGET) return { max_tokens };
  return { max_tokens, thinking: { type: 'enabled', budget_tokens: cappedBudget } };
}
