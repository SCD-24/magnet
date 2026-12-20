import type { Provider } from './config.js';
import type { Effort } from './providers/types.js';

export type AnthropicEffortMode = 'effort' | 'budget';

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
const MIN_EFFORT_MAJOR = 4;
const ALL_EFFORT_MAJOR = 5;
const ALL_EFFORT_MINOR = 6;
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

const OPENAI_CONTEXT: readonly { id: RegExp; tokens: number }[] = [
  { id: new RegExp(`^gpt-6(?:\\.\\d+)?-(?:astra|sol|terra|luna)${DATED}`), tokens: 1_050_000 },
  { id: new RegExp(`^gpt-5\\.5${DATED}`), tokens: 1_050_000 },
  { id: new RegExp(`^gpt-5${DATED}`), tokens: 400_000 },
  { id: new RegExp(`^gpt-4\\.1${DATED}`), tokens: 1_047_576 },
  { id: new RegExp(`^gpt-4o${DATED}`), tokens: 128_000 },
  { id: new RegExp(`^o3${DATED}`), tokens: 200_000 },
];

export function openaiSupportsEffort(model: string): boolean {
  return OPENAI_REASONING.test(model) && !OPENAI_NO_EFFORT.test(model);
}

const GEMINI_CHAT = /^gemini-/;
const GEMINI_NON_CHAT =
  /embedding|tts|image|imagen|veo|audio|live|aqa|transcribe|robotics|computer-use|lyria|learnlm|antigravity|deep-research|customtools|nano-banana/;
const GEMINI_EFFORT = /^gemini-(?:2\.5|[3-9])(?:[.-]|$)/;
const GEMINI_CONTEXT = /^gemini-(?:2\.5|[34])(?:[.-]|$)/;
const GEMINI_CONTEXT_TOKENS = 1_048_576;

export function isGeminiChatModel(model: string): boolean {
  return GEMINI_CHAT.test(model) && !GEMINI_NON_CHAT.test(model);
}

export function geminiSupportsEffort(model: string): boolean {
  return isGeminiChatModel(model) && GEMINI_EFFORT.test(model);
}

export type GeminiThinkingLevel = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

const LOW_TO_HIGH: readonly GeminiThinkingLevel[] = ['low', 'medium', 'high'];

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

export function geminiSupportsThinkingLevel(model: string): boolean {
  return geminiThinkingLevel(model, 'medium') !== undefined;
}

export function staticContextLength(provider: Provider, model: string): number | undefined {
  if (provider === 'anthropic') return anthropicContextLength(model);
  if (provider === 'openai') return OPENAI_CONTEXT.find((e) => e.id.test(model))?.tokens;
  if (provider === 'gemini') return GEMINI_CONTEXT.test(model) ? GEMINI_CONTEXT_TOKENS : undefined;
  return undefined;
}
