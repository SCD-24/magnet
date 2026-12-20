import { toThoughtStep } from './gemini-interactions-reasoning.js';
import type { GeminiThoughtStep } from './gemini-interactions-reasoning.js';
import { geminiThinkingLevel } from '../model-capabilities.js';
import { isValidGeminiModelId } from './gemini-interactions-url.js';
import { resultText, usableResultParts } from './types.js';
import type { NeutralMessage, ParamBlock, ProviderRequest, ToolResultPart } from './types.js';

const IMAGE_TYPES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/webp']);

const IMAGE_UNSUPPORTED_TEXT = '[Image omitted: image type not supported.]';

export type GeminiContent =
  { type: 'text'; text: string } | { type: 'image'; mime_type: string; data: string };

export type GeminiStep =
  | { type: 'user_input'; content: GeminiContent[] }
  | { type: 'model_output'; content: GeminiContent[] }
  | { type: 'function_call'; id: string; name: string; arguments: Record<string, unknown> }
  | {
      type: 'function_result';
      call_id: string;
      name?: string;
      result: GeminiContent[];
      is_error?: true;
    }
  | GeminiThoughtStep;

export interface GeminiBody {
  model: string;
  input: GeminiStep[];
  stream: true;
  store: false;
  system_instruction?: string;
  tools?: { type: 'function'; name: string; description: string; parameters: unknown }[];
  generation_config: { max_output_tokens: number; thinking_level?: string };
}

const HTTP_BAD_REQUEST = 400;

export class GeminiRequestError extends Error {
  readonly status = HTTP_BAD_REQUEST;

  constructor() {
    super('gemini request rejected: invalid model id');
    this.name = 'GeminiRequestError';
  }
}

interface Ctx {
  names: Map<string, string>;
  supportsImages: boolean;
}

function resultContent(parts: ToolResultPart[]): GeminiContent[] {
  return parts.map((p): GeminiContent => {
    if (p.type === 'text') return p;
    if (!IMAGE_TYPES.has(p.source.media_type))
      return { type: 'text', text: IMAGE_UNSUPPORTED_TEXT };
    return { type: 'image', mime_type: p.source.media_type, data: p.source.data };
  });
}

function resultStep(b: Extract<ParamBlock, { type: 'tool_result' }>, ctx: Ctx): GeminiStep {
  const parts = usableResultParts(b.content, ctx.supportsImages);
  const content = resultContent(parts);
  const step: GeminiStep = {
    type: 'function_result',
    call_id: b.tool_use_id,
    result: content.length > 0 ? content : [{ type: 'text', text: resultText(parts) }],
  };
  const name = ctx.names.get(b.tool_use_id);
  if (name !== undefined) step.name = name;
  if (b.is_error) step.is_error = true;
  return step;
}

function argumentsOf(input: unknown): Record<string, unknown> {
  return typeof input === 'object' && input !== null && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : {};
}

function nonTextSteps(b: ParamBlock, ctx: Ctx): GeminiStep[] {
  if (b.type === 'tool_use') {
    ctx.names.set(b.id, b.name);
    return [{ type: 'function_call', id: b.id, name: b.name, arguments: argumentsOf(b.input) }];
  }
  if (b.type === 'tool_result') return [resultStep(b, ctx)];
  if (b.type === 'reasoning') {
    const step = toThoughtStep(b);
    return step === undefined ? [] : [step];
  }
  return [];
}

function textSteps(role: 'user' | 'assistant', text: string): GeminiStep[] {
  if (text === '') return [];
  const content: GeminiContent[] = [{ type: 'text', text }];
  return [{ type: role === 'user' ? 'user_input' : 'model_output', content }];
}

function blockSteps(role: 'user' | 'assistant', blocks: ParamBlock[], ctx: Ctx): GeminiStep[] {
  const out: GeminiStep[] = [];
  let run = '';
  for (const b of blocks) {
    if (b.type === 'text') {
      run += b.text;
      continue;
    }
    out.push(...textSteps(role, run), ...nonTextSteps(b, ctx));
    run = '';
  }
  return [...out, ...textSteps(role, run)];
}

export function toGeminiSteps(messages: NeutralMessage[], supportsImages = false): GeminiStep[] {
  const ctx: Ctx = { names: new Map(), supportsImages };
  return messages.flatMap((m) => {
    const blocks: ParamBlock[] =
      typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content;
    return blockSteps(m.role, blocks, ctx);
  });
}

export function buildGeminiBody(req: ProviderRequest): GeminiBody {
  if (!isValidGeminiModelId(req.model)) throw new GeminiRequestError();
  const body: GeminiBody = {
    model: req.model,
    input: toGeminiSteps(req.messages, req.supportsImages === true),
    stream: true,
    store: false,
    generation_config: { max_output_tokens: req.maxTokens },
  };
  const system = [req.system, req.context].filter((s) => s !== '').join('\n\n');
  if (system !== '') body.system_instruction = system;
  const level = req.effort === undefined ? undefined : geminiThinkingLevel(req.model, req.effort);
  if (level !== undefined) body.generation_config.thinking_level = level;
  if (req.tools.length > 0) {
    body.tools = req.tools.map((t) => ({
      type: 'function',
      name: t.name,
      description: t.description,
      parameters: t.input_schema,
    }));
  }
  return body;
}
