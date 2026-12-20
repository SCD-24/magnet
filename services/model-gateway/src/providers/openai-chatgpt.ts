import { reasoningItems, toReasoningReply } from './responses-reasoning.js';
import type { ReasoningItem } from './responses-reasoning.js';
import { DEFAULT_STREAM_IDLE_TIMEOUT_MS, StreamStalledError } from './stream-idle.js';
import type {
  NeutralMessage,
  ParamBlock,
  ProviderAdapter,
  ProviderAuth,
  ProviderReply,
  ProviderRequest,
  ReplyBlock,
} from './types.js';
import { resultText, usableResultParts } from './types.js';

const HTTP_OK_MIN = 200;
const HTTP_OK_MAX = 299;
const HTTP_BAD_GATEWAY = 502;
const VERIFY_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 16_777_216;
const SSE_EVENT_SEPARATOR = /\r?\n\r?\n/;

export interface ChatgptOptions {
  baseUrl: string;
  fetch?: typeof fetch;
  logger: { warn(obj: object, msg: string): void };
  idleTimeoutMs?: number;
  maxResponseBytes?: number;
}

export type ResponsesItem =
  | {
      type: 'message';
      role: 'user';
      content: (
        { type: 'input_text'; text: string } | { type: 'input_image'; image_url: string }
      )[];
    }
  | { type: 'message'; role: 'assistant'; content: { type: 'output_text'; text: string }[] }
  | { type: 'function_call'; call_id: string; name: string; arguments: string }
  | { type: 'function_call_output'; call_id: string; output: string }
  | ReasoningItem;

interface SseEvent {
  type?: string;
  item?: {
    type?: string;
    id?: string;
    summary?: { type?: string; text?: string }[];
    encrypted_content?: string | null;
    call_id?: string;
    name?: string;
    arguments?: string;
    content?: { type?: string; text?: string }[];
  };
  response?: {
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      input_tokens_details?: { cached_tokens?: number } | null;
    } | null;
    error?: { message?: string } | null;
  };
}

const textOf = (blocks: ParamBlock[]): string =>
  blocks.map((b) => (b.type === 'text' ? b.text : '')).join('');

function toolResultItems(
  b: Extract<ParamBlock, { type: 'tool_result' }>,
  supportsImages: boolean,
): ResponsesItem[] {
  const parts = usableResultParts(b.content, supportsImages);
  const text = resultText(parts);
  const output = b.is_error ? `Error: ${text}` : text;
  const out: ResponsesItem[] = [{ type: 'function_call_output', call_id: b.tool_use_id, output }];
  for (const p of parts) {
    if (p.type !== 'image') continue;
    const lead = {
      type: 'input_text' as const,
      text: `Image returned by tool call ${b.tool_use_id}:`,
    };
    const url = `data:${p.source.media_type};base64,${p.source.data}`;
    const image = { type: 'input_image' as const, image_url: url };
    out.push({ type: 'message', role: 'user', content: [lead, image] });
  }
  return out;
}

function textItems(role: 'user' | 'assistant', text: string): ResponsesItem[] {
  if (text === '') return [];
  return role === 'user'
    ? [{ type: 'message', role, content: [{ type: 'input_text', text }] }]
    : [{ type: 'message', role, content: [{ type: 'output_text', text }] }];
}

function nonTextItems(b: ParamBlock, supportsImages: boolean): ResponsesItem[] {
  if (b.type === 'tool_use') {
    const args = JSON.stringify(b.input);
    return [{ type: 'function_call', call_id: b.id, name: b.name, arguments: args }];
  }
  return b.type === 'tool_result' ? toolResultItems(b, supportsImages) : [];
}

function userItems(blocks: ParamBlock[], supportsImages: boolean): ResponsesItem[] {
  const out: ResponsesItem[] = [];
  let run: ParamBlock[] = [];
  for (const b of blocks) {
    if (b.type === 'text') {
      run.push(b);
      continue;
    }
    out.push(...textItems('user', textOf(run)), ...nonTextItems(b, supportsImages));
    run = [];
  }
  out.push(...textItems('user', textOf(run)));
  return out;
}

function blockItems(
  role: 'user' | 'assistant',
  blocks: ParamBlock[],
  supportsImages: boolean,
): ResponsesItem[] {
  if (role === 'user') return userItems(blocks, supportsImages);
  const calls = blocks.flatMap((b) => nonTextItems(b, supportsImages));
  return [...reasoningItems(blocks), ...textItems(role, textOf(blocks)), ...calls];
}

export function toResponsesInput(
  messages: NeutralMessage[],
  supportsImages = false,
): ResponsesItem[] {
  return messages.flatMap((m) => {
    const blocks: ParamBlock[] =
      typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content;
    return blockItems(m.role, blocks, supportsImages);
  });
}

export function buildResponsesBody(req: ProviderRequest): Record<string, unknown> {
  const instructions = [req.system, req.context].filter((s) => s !== '').join('\n\n');
  const body: Record<string, unknown> = {
    model: req.model,
    instructions,
    input: toResponsesInput(req.messages, req.supportsImages === true),
    stream: true,
    store: false,
    prompt_cache_key: req.prefixHash,
  };
  if (req.effort !== undefined) {
    body.reasoning = { effort: req.effort };
    body.include = ['reasoning.encrypted_content'];
  }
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

function headersFor(auth: ProviderAuth): Record<string, string> {
  if (auth.kind !== 'oauth') throw new Error('chatgpt adapter requires oauth credentials');
  const h: Record<string, string> = { Authorization: `Bearer ${auth.accessToken}` };
  if (auth.accountId !== undefined) h['chatgpt-account-id'] = auth.accountId;
  return h;
}

async function ensureOk(res: Response): Promise<void> {
  if (res.status >= HTTP_OK_MIN && res.status <= HTTP_OK_MAX) return;
  await res.text().catch(() => '');
  throw Object.assign(new Error(`chatgpt request failed: HTTP ${res.status}`), {
    status: res.status,
  });
}

function parseEvents(raw: string, logger: ChatgptOptions['logger']): SseEvent[] {
  const events: SseEvent[] = [];
  for (const chunk of raw.split(SSE_EVENT_SEPARATOR)) {
    const data = chunk
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice('data:'.length).trim())
      .join('');
    if (data === '' || data === '[DONE]') continue;
    try {
      events.push(JSON.parse(data) as SseEvent);
    } catch {
      logger.warn({}, 'unparseable chatgpt stream event');
    }
  }
  return events;
}

function parseArgs(raw: string | undefined, logger: ChatgptOptions['logger']): unknown {
  try {
    const parsed: unknown = JSON.parse(raw ?? '{}');
    if (typeof parsed === 'object' && parsed !== null) return parsed;
  } catch {}
  logger.warn({}, 'unparseable tool call arguments');
  return {};
}

function itemBlocks(item: NonNullable<SseEvent['item']>, log: ChatgptOptions['logger']) {
  const out: ReplyBlock[] = [];
  if (item.type === 'message') {
    const text = (item.content ?? []).map((c) => (c.type === 'output_text' ? c.text : '')).join('');
    if (text !== '') out.push({ type: 'text', text });
  } else if (item.type === 'function_call') {
    const input = parseArgs(item.arguments, log);
    out.push({ type: 'tool_use', id: item.call_id ?? '', name: item.name ?? '', input });
  } else if (item.type === 'reasoning') {
    const reasoning = toReasoningReply(item);
    if (reasoning !== undefined) out.push(reasoning);
  }
  return out;
}

export function replyFromStream(raw: string, logger: ChatgptOptions['logger']): ProviderReply {
  const content: ReplyBlock[] = [];
  let stopReason = 'end_turn';
  let usage: RawUsage;
  for (const ev of parseEvents(raw, logger)) {
    if (ev.type === 'response.failed') {
      throw new Error(`chatgpt response failed: ${ev.response?.error?.message ?? 'unknown'}`);
    }
    if (ev.type === 'response.output_item.done' && ev.item !== undefined) {
      content.push(...itemBlocks(ev.item, logger));
    } else if (ev.type === 'response.incomplete') stopReason = 'max_tokens';
    if (ev.response?.usage) usage = ev.response.usage;
  }
  if (content.some((b) => b.type === 'tool_use')) stopReason = 'tool_use';
  return { content, stopReason, usage: mapUsage(usage) };
}

type RawUsage = NonNullable<SseEvent['response']>['usage'];

function mapUsage(usage: RawUsage): ProviderReply['usage'] {
  return {
    inputTokens: usage?.input_tokens ?? 0,
    outputTokens: usage?.output_tokens ?? 0,
    cacheReadTokens: usage?.input_tokens_details?.cached_tokens ?? 0,
    cacheWriteTokens: 0,
  };
}

function modelsInit(auth: ProviderAuth): RequestInit {
  return {
    headers: headersFor(auth),
    redirect: 'error',
    signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
  };
}

function readChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleMs: number,
): ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']> {
  const stalled = () =>
    new StreamStalledError({
      reason: 'no_bytes',
      ...{ msSinceLastByte: idleMs, msSinceLastContent: idleMs, elapsedMs: idleMs },
    });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      void reader.cancel().catch(() => undefined);
      reject(stalled());
    }, idleMs);
    timer.unref();
    reader.read().then(
      (chunk) => (clearTimeout(timer), resolve(chunk)),
      (err: unknown) => (clearTimeout(timer), reject(err)),
    );
  });
}

async function readBoundedSse(res: Response, idleMs: number, maxBytes: number): Promise<string> {
  if (res.body === null) return res.text();
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = '';
  for (;;) {
    const { done, value } = await readChunk(reader, idleMs);
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw Object.assign(new Error('response exceeded max size'), { status: HTTP_BAD_GATEWAY });
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

function generateInit(auth: ProviderAuth, req: ProviderRequest): RequestInit {
  return {
    method: 'POST',
    ...(req.signal === undefined ? {} : { signal: req.signal }),
    headers: {
      ...headersFor(auth),
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    },
    body: JSON.stringify(buildResponsesBody(req)),
    redirect: 'error',
  };
}

export function createChatgptAdapter(opts: ChatgptOptions): ProviderAdapter {
  const doFetch = opts.fetch ?? fetch;
  const base = opts.baseUrl.replace(/\/+$/, '');
  const idleMs = opts.idleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
  const maxBytes = opts.maxResponseBytes ?? MAX_RESPONSE_BYTES;
  return {
    async generate(auth, req) {
      req.signal?.throwIfAborted();
      const res = await doFetch(`${base}/codex/responses`, generateInit(auth, req));
      await ensureOk(res);
      return replyFromStream(await readBoundedSse(res, idleMs, maxBytes), opts.logger);
    },
    async verify(auth) {
      await ensureOk(await doFetch(`${base}/codex/models`, modelsInit(auth)));
    },
  };
}
