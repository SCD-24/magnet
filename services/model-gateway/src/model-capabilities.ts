import type { Provider } from './config.js';
import type { Effort } from './providers/types.js';

/**
 * How an Anthropic model takes effort: `output_config.effort`, or extended thinking with a
 * `budget_tokens` budget for the models that have no effort parameter.
 */
export type AnthropicEffortMode = 'effort' | 'budget';

/** Extended-thinking budget per effort for budget-mode Anthropic models. */
export const ANTHROPIC_THINKING_BUDGET: Readonly<Record<Effort, number>> = {
  low: 2048,
  medium: 8192,
  high: 24576,
};

const ANTHROPIC_ID =
  /^claude-(?<family>opus|sonnet|haiku)-(?<major>\d+)(?:-(?<minor>\d{1,2}))?(?:-\d{8})?$/;
const ANTHROPIC_ALWAYS_EFFORT = /^claude-(?:fable|mythos)-/;
const ANTHROPIC_LEGACY_BUDGET = /^claude-3-7-sonnet(?:-\d{8})?$/;
const LONG_CONTEXT = 1_000_000;
const STANDARD_CONTEXT = 200_000;
/** Oldest major version with any effort control (Claude 4). */
const MIN_EFFORT_MAJOR = 4;
/** From this major on every model takes output_config.effort (Claude 5). */
const ALL_EFFORT_MAJOR = 5;
/** Claude 4.x minor from which effort and 1M context apply to every family (4.6). */
const ALL_EFFORT_MINOR = 6;
/** Claude 4.5: Opus takes effort, Sonnet and Haiku a thinking budget; 200K context. */
const MINOR_4_5 = 5;

interface AnthropicVersion {
  family: string;
  major: number;
  minor: number;
}

function anthropicVersion(model: string): AnthropicVersion | undefined {
  const g = ANTHROPIC_ID.exec(model)?.groups;
  if (g === undefined) return undefined;
  return { family: g.family!, major: Number(g.major), minor: Number(g.minor ?? '0') };
}

/**
 * The effort mode of an Anthropic model: Fable, Mythos, every 5.x model, 4.6 and later, and Opus
 * 4.5 take `output_config.effort`; Sonnet 4.5, Haiku 4.5 and older 4.x / 3.7 take a thinking
 * budget; anything else (older or unknown ids) has no effort control.
 * @param model - Anthropic model id, alias or dated snapshot.
 * @returns the mode, or undefined when the model has no effort control.
 */
export function anthropicEffortMode(model: string): AnthropicEffortMode | undefined {
  if (ANTHROPIC_ALWAYS_EFFORT.test(model)) return 'effort';
  if (ANTHROPIC_LEGACY_BUDGET.test(model)) return 'budget';
  const v = anthropicVersion(model);
  if (v === undefined || v.major < MIN_EFFORT_MAJOR) return undefined;
  if (v.major >= ALL_EFFORT_MAJOR || v.minor >= ALL_EFFORT_MINOR) return 'effort';
  if (v.family === 'opus' && v.minor === MINOR_4_5) return 'effort';
  return 'budget';
}

function anthropicContextLength(model: string): number | undefined {
  if (ANTHROPIC_ALWAYS_EFFORT.test(model)) return LONG_CONTEXT;
  const v = anthropicVersion(model);
  if (v === undefined || v.major < MIN_EFFORT_MAJOR) return undefined;
  if (v.major >= ALL_EFFORT_MAJOR || v.minor >= ALL_EFFORT_MINOR) return LONG_CONTEXT;
  return v.minor === MINOR_4_5 ? STANDARD_CONTEXT : undefined;
}

const OPENAI_REASONING = /^(?:o1|o3|o4-mini|gpt-5|gpt-6)(?![0-9])/;
const OPENAI_NO_EFFORT = /^o1-(?:mini|preview)|^gpt-[\d.]+-pro|-chat|search|realtime|audio/;
const DATED = '(?:-\\d{4}-\\d{2}-\\d{2})?$';

/** OpenAI context windows (developers.openai.com model pages); exact families only. */
const OPENAI_CONTEXT: readonly { id: RegExp; tokens: number }[] = [
  { id: new RegExp(`^gpt-6(?:\\.\\d+)?-(?:astra|sol|terra|luna)${DATED}`), tokens: 1_050_000 },
  { id: new RegExp(`^gpt-5\\.5${DATED}`), tokens: 1_050_000 },
  { id: new RegExp(`^gpt-5${DATED}`), tokens: 400_000 },
  { id: new RegExp(`^gpt-4\\.1${DATED}`), tokens: 1_047_576 },
  { id: new RegExp(`^gpt-4o${DATED}`), tokens: 128_000 },
  { id: new RegExp(`^o3${DATED}`), tokens: 200_000 },
];

/**
 * Whether an OpenAI model takes `reasoning_effort` / `reasoning.effort` (o-series and GPT-5+
 * reasoning models; not the chat, pro, search, realtime or audio variants).
 * @param model - OpenAI model id.
 * @returns true for a known reasoning model.
 */
export function openaiSupportsEffort(model: string): boolean {
  return OPENAI_REASONING.test(model) && !OPENAI_NO_EFFORT.test(model);
}

/** Gemini chat models: `gemini-` ids only (Gemma and other listed models lack tools). */
const GEMINI_CHAT = /^gemini-/;
const GEMINI_NON_CHAT =
  /embedding|tts|image|imagen|veo|audio|live|aqa|transcribe|robotics|computer-use|lyria|learnlm|antigravity|deep-research|customtools|nano-banana/;
/** Gemini 2.5 and later take `reasoning_effort` (2.5 maps it to a thinking budget). */
const GEMINI_EFFORT = /^gemini-(?:2\.5|[3-9])(?:[.-]|$)/;
/** Gemini 2.5, 3.x and 4 list a 1,048,576 token window (input, thinking and output share it). */
const GEMINI_CONTEXT = /^gemini-(?:2\.5|[34])(?:[.-]|$)/;
const GEMINI_CONTEXT_TOKENS = 1_048_576;

/**
 * Whether a Gemini model id is a text chat model (not embedding, speech, image, video, live or
 * Gemma), judged on the id because the OpenAI-compatible list carries nothing else.
 * @param model - Gemini model id without the `models/` prefix.
 * @returns true for a chat model.
 */
export function isGeminiChatModel(model: string): boolean {
  return GEMINI_CHAT.test(model) && !GEMINI_NON_CHAT.test(model);
}

/**
 * Whether a Gemini model takes `reasoning_effort` (2.5 and later chat models).
 * @param model - Gemini model id.
 * @returns true for a known thinking model.
 */
export function geminiSupportsEffort(model: string): boolean {
  return isGeminiChatModel(model) && GEMINI_EFFORT.test(model);
}

/** Thinking levels the Interactions API names; the gateway's effort maps onto the supported ones. */
export type GeminiThinkingLevel = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

const LOW_TO_HIGH: readonly GeminiThinkingLevel[] = ['low', 'medium', 'high'];

/**
 * Levels each documented Gemini model accepts as `thinking_level`
 * (https://aistudio.google.com/docs/thinking, "Controlling thinking", read 2026-12-10). Exact
 * ids only: a model not listed gets no effort control rather than a level the API might refuse
 * with a 400. Only low, medium and high are ever sent (see {@link geminiThinkingLevel}).
 */
const GEMINI_THINKING_LEVELS: Readonly<Record<string, readonly GeminiThinkingLevel[]>> = {
  'gemini-4-carbon': LOW_TO_HIGH,
  'gemini-4-neon': [...LOW_TO_HIGH, 'xhigh'],
  'gemini-4-hydrogen': [...LOW_TO_HIGH, 'xhigh'],
  'gemini-3.8-flash': LOW_TO_HIGH,
  'gemini-3.6-flash': ['minimal', ...LOW_TO_HIGH],
  'gemini-3.5-flash-lite': ['minimal', ...LOW_TO_HIGH],
  'gemini-3.1-pro-preview': LOW_TO_HIGH,
  'gemini-3.1-flash-lite': ['minimal', ...LOW_TO_HIGH],
  'gemini-3-flash-preview': ['minimal', ...LOW_TO_HIGH],
  'gemini-3-pro-preview': ['low', 'high'],
};

/**
 * The Interactions `thinking_level` for an effort on a Gemini model: the same-named level when
 * the model supports it, else the nearest higher supported level (the highest when none is
 * higher). The gateway never sends `xhigh` or `minimal`: they stay opt-in model defaults.
 * @param model - Gemini model id.
 * @param effort - the requested effort.
 * @returns the level, or undefined when the model has no known level control.
 */
export function geminiThinkingLevel(
  model: string,
  effort: Effort,
): GeminiThinkingLevel | undefined {
  if (!Object.hasOwn(GEMINI_THINKING_LEVELS, model)) return undefined;
  const supported = GEMINI_THINKING_LEVELS[model]!.filter((l) => LOW_TO_HIGH.includes(l));
  if (supported.includes(effort)) return effort;
  const wanted = LOW_TO_HIGH.indexOf(effort);
  return supported.find((l) => LOW_TO_HIGH.indexOf(l) > wanted) ?? supported[supported.length - 1];
}

/**
 * Whether a Gemini model has a documented `thinking_level` control (the Interactions API).
 * @param model - Gemini model id.
 * @returns true for a documented model id.
 */
export function geminiSupportsThinkingLevel(model: string): boolean {
  return geminiThinkingLevel(model, 'medium') !== undefined;
}

/**
 * Context window from the maintained model-id map, for providers whose model list omits it.
 * OpenRouter (which lists it) and unknown ids return undefined.
 * @param provider - the provider.
 * @param model - the model id.
 * @returns the context window in tokens, or undefined when unknown.
 */
export function staticContextLength(provider: Provider, model: string): number | undefined {
  if (provider === 'anthropic') return anthropicContextLength(model);
  if (provider === 'openai') return OPENAI_CONTEXT.find((e) => e.id.test(model))?.tokens;
  if (provider === 'gemini') return GEMINI_CONTEXT.test(model) ? GEMINI_CONTEXT_TOKENS : undefined;
  return undefined;
}
