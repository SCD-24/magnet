import { toReasoningReply } from './gemini-interactions-reasoning.js';
import type { ProviderReply, ReplyBlock } from './types.js';

export const MAX_EVENT_CHARS = 33_554_432;

const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_RATE_LIMITED = 429;
const HTTP_SERVER_ERROR = 500;
const HTTP_UNAVAILABLE = 503;
const HTTP_GATEWAY_TIMEOUT = 504;

const ERROR_CODE_STATUS: Readonly<Record<string, number>> = {
  invalid_request: HTTP_BAD_REQUEST,
  failed_precondition: HTTP_BAD_REQUEST,
  parameter_unknown: HTTP_BAD_REQUEST,
  authentication: HTTP_UNAUTHORIZED,
  permission_denied: HTTP_FORBIDDEN,
  not_found: HTTP_NOT_FOUND,
  model_not_found: HTTP_NOT_FOUND,
  rate_limit_exceeded: HTTP_RATE_LIMITED,
  quota_exceeded: HTTP_RATE_LIMITED,
  too_many_requests: HTTP_RATE_LIMITED,
  api_error: HTTP_SERVER_ERROR,
  service_unavailable: HTTP_UNAVAILABLE,
  deadline_exceeded: HTTP_GATEWAY_TIMEOUT,
  gateway_timeout: HTTP_GATEWAY_TIMEOUT,
};

export interface SseMessage {
  event?: string;
  data: string;
}

export class SseParser {
  private buffer = '';

  push(chunk: string): SseMessage[] {
    this.buffer = (this.buffer + chunk).replace(/\r\n/g, '\n');
    const out: SseMessage[] = [];
    for (let end = this.buffer.indexOf('\n\n'); end >= 0; end = this.buffer.indexOf('\n\n')) {
      const message = parseBlock(this.buffer.slice(0, end));
      this.buffer = this.buffer.slice(end + '\n\n'.length);
      if (message !== undefined) out.push(message);
    }
    if (this.buffer.length > MAX_EVENT_CHARS) throw new Error('stream event too large');
    return out;
  }
}

function parseBlock(block: string): SseMessage | undefined {
  const data: string[] = [];
  let event: string | undefined;
  for (const line of block.split('\n')) {
    if (line.startsWith('data:')) data.push(line.slice('data:'.length).replace(/^ /, ''));
    else if (line.startsWith('event:')) event = line.slice('event:'.length).trim();
  }
  if (data.length === 0) return undefined;
  return event === undefined ? { data: data.join('\n') } : { event, data: data.join('\n') };
}

type Json = Record<string, unknown>;

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

export const MAX_TOKEN_COUNT = 10_000_000;

const count = (v: unknown): number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? Math.min(v, MAX_TOKEN_COUNT) : 0;

function statusError(message: string, status: number | undefined): Error {
  return Object.assign(new Error(message), status === undefined ? {} : { status });
}

interface StepAcc {
  type: string;
  text: string;
  signature: string;
  id: string;
  name: string;
  args: string;
  initialArgs: unknown;
}

function textOfParts(parts: unknown): string {
  if (!Array.isArray(parts)) return '';
  return parts.map((p: unknown) => (isObj(p) && typeof p.text === 'string' ? p.text : '')).join('');
}

function newStep(step: Json): StepAcc {
  const str = (v: unknown): string => (typeof v === 'string' ? v : '');
  return {
    type: str(step.type),
    text: textOfParts(step.content),
    signature: str(step.signature),
    id: str(step.id),
    name: str(step.name),
    args: '',
    initialArgs: step.arguments,
  };
}

function applyDelta(acc: StepAcc, delta: Json): void {
  if (delta.type === 'text' && typeof delta.text === 'string') acc.text += delta.text;
  else if (delta.type === 'arguments_delta' && typeof delta.arguments === 'string') {
    acc.args += delta.arguments;
  } else if (delta.type === 'thought_signature' && typeof delta.signature === 'string') {
    acc.signature = delta.signature;
  }
}

interface RawUsage {
  total_input_tokens?: unknown;
  total_output_tokens?: unknown;
  total_thought_tokens?: unknown;
  total_cached_tokens?: unknown;
}

export interface FoldLogger {
  warn(obj: object, msg: string): void;
}

export class InteractionFolder {
  private readonly steps = new Map<number, StepAcc>();
  private status = '';
  private usage: RawUsage | undefined;

  constructor(private readonly logger: FoldLogger | undefined) {}

  handle(ev: unknown): void {
    if (!isObj(ev)) return;
    const type = ev.event_type;
    if (type === 'error') throw errorEventFailure(ev.error);
    if (type === 'step.start' && typeof ev.index === 'number' && isObj(ev.step)) {
      this.steps.set(ev.index, newStep(ev.step));
    } else if (type === 'step.delta' && typeof ev.index === 'number' && isObj(ev.delta)) {
      const acc = this.steps.get(ev.index);
      if (acc !== undefined) applyDelta(acc, ev.delta);
    } else if (type === 'interaction.completed' && isObj(ev.interaction)) {
      this.complete(ev.interaction);
    }
  }

  private complete(interaction: Json): void {
    if (typeof interaction.status === 'string') this.status = interaction.status;
    if (isObj(interaction.usage)) this.usage = interaction.usage;
    if (this.status === 'failed' || this.status === 'cancelled') {
      throw statusError('model provider interaction failed', HTTP_SERVER_ERROR);
    }
  }

  get completed(): boolean {
    return this.status !== '';
  }

  result(): ProviderReply {
    const content = [...this.steps.entries()]
      .sort(([a], [b]) => a - b)
      .flatMap(([, acc]) => this.blocksOf(acc));
    const usage = this.usage ?? {};
    const input = count(usage.total_input_tokens);
    return {
      content,
      stopReason: stopReason(this.status, content),
      usage: {
        inputTokens: input,
        outputTokens: Math.min(
          count(usage.total_output_tokens) + count(usage.total_thought_tokens),
          MAX_TOKEN_COUNT,
        ),
        cacheReadTokens: Math.min(count(usage.total_cached_tokens), input),
        cacheWriteTokens: 0,
      },
    };
  }

  private blocksOf(acc: StepAcc): ReplyBlock[] {
    if (acc.type === 'model_output')
      return acc.text === '' ? [] : [{ type: 'text', text: acc.text }];
    if (acc.type === 'thought') {
      const reasoning = toReasoningReply(acc.signature);
      return reasoning === undefined ? [] : [reasoning];
    }
    if (acc.type !== 'function_call') return [];
    return [{ type: 'tool_use', id: acc.id, name: acc.name, input: this.argsOf(acc) }];
  }

  private argsOf(acc: StepAcc): unknown {
    if (acc.args === '') return isObj(acc.initialArgs) ? acc.initialArgs : {};
    try {
      const parsed: unknown = JSON.parse(acc.args);
      if (isObj(parsed)) return parsed;
    } catch {}
    this.logger?.warn({ tool: acc.name }, 'unparseable tool call arguments');
    return {};
  }
}

function stopReason(status: string, content: ReplyBlock[]): string {
  if (content.some((b) => b.type === 'tool_use') || status === 'requires_action') return 'tool_use';
  if (status === 'incomplete' || status === 'requires_continuation') return 'max_tokens';
  return status === 'completed' ? 'end_turn' : status;
}

function errorEventFailure(error: unknown): Error {
  const code = isObj(error) && typeof error.code === 'string' ? error.code : '';
  const status = Object.hasOwn(ERROR_CODE_STATUS, code) ? ERROR_CODE_STATUS[code] : undefined;
  return statusError('model provider stream error', status);
}
