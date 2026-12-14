import { ANTHROPIC_THINKING_BUDGET, anthropicEffortMode } from '../model-capabilities.js';
import type { Effort, NeutralMessage, ReasoningParam, ReasoningReply } from './types.js';

/** A thinking block as the Messages API takes it back. */
export type ThinkingParam =
  | { type: 'thinking'; thinking: string; signature: string }
  | { type: 'redacted_thinking'; data: string };

/** Effort-related Messages API params. */
export interface AnthropicEffortParams {
  max_tokens: number;
  thinking?: { type: 'enabled'; budget_tokens: number };
  output_config?: { effort: Effort };
}

/** Reply content block fields read here. */
interface RawBlock {
  type: string;
  thinking?: string;
  signature?: string;
  data?: string;
}

/**
 * A thinking or redacted_thinking reply block as a neutral reasoning block; `opaque_state` keeps
 * the signature (or the redacted data) the API needs back.
 * @param b - one reply content block.
 * @returns the reasoning block, or undefined for any other block or one missing its state.
 */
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

/**
 * A neutral reasoning block back as the thinking block it came from, unchanged.
 * @param b - reasoning block (already filtered to this provider).
 * @returns the thinking block, or undefined when the state is not one this adapter wrote.
 */
export function toThinkingParam(b: ReasoningParam): ThinkingParam | undefined {
  const state = parseState(b.opaque_state);
  if (typeof state?.data === 'string') return { type: 'redacted_thinking', data: state.data };
  if (typeof state?.signature === 'string') {
    return { type: 'thinking', thinking: b.text, signature: state.signature };
  }
  return undefined;
}

/**
 * Whether the last assistant message is a tool_use turn sent without its thinking block (its
 * reasoning was dropped: a resumed step, a retried attempt, an edited earlier message). With an
 * explicit `thinking` param the Messages API refuses such a turn, so thinking stays off then.
 */
function toolTurnWithoutThinking(messages: NeutralMessage[]): boolean {
  const last = [...messages].reverse().find((m) => m.role === 'assistant');
  if (last === undefined || typeof last.content === 'string') return false;
  const blocks = last.content;
  const thinks = blocks.some((b) => b.type === 'reasoning' && toThinkingParam(b) !== undefined);
  return !thinks && blocks.some((b) => b.type === 'tool_use');
}

/** Anthropic's minimum accepted extended-thinking budget_tokens. */
const MIN_THINKING_BUDGET = 1024;

/**
 * Effort params for a model: `output_config.effort` where supported, else an extended-thinking
 * budget with max_tokens raised above it (capped at `modelMax` so Anthropic never returns 400);
 * only max_tokens when effort is unset or unsupported, or when the budget would meet a tool turn
 * sent without its thinking block.
 * @param model - Anthropic model id.
 * @param maxTokens - the request's max_tokens.
 * @param effort - the requested effort, if any.
 * @param messages - the request's messages.
 * @param modelMax - optional model output token ceiling.
 * @returns params to merge into the request.
 */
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
