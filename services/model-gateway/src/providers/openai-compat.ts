import { abortOnSignal } from './abort.js';
import { effortParams, limitParams } from './openai-compat-params.js';
import { signatureField, signaturesFor, toSignatureBlock } from './gemini-signature.js';
import { withStreamStatus } from './stream-error.js';
import { DEFAULT_STREAM_IDLE_TIMEOUT_MS, StreamStalledError, watchIdle } from './stream-idle.js';
import type {
  CacheTtl,
  CacheTtls,
  NeutralMessage,
  ParamBlock,
  ProviderAdapter,
  ProviderAuth,
  ProviderReply,
  ProviderRequest,
  ReplyBlock,
} from './types.js';
import { cacheTiers, resultText, usableResultParts } from './types.js';

/** Which OpenAI-compatible backend to talk to. */
export type Flavour = 'openai' | 'openrouter' | 'gemini';

/** Model id prefixes for which OpenRouter honours explicit cache_control (see cachePlan). */
const OPENROUTER_CACHE_PREFIXES = ['anthropic/', 'google/'];

/** Cache lifetimes when none are configured. */
const DEFAULT_TTLS: CacheTtls = { stable: '5m', conversation: '5m' };

const STOP_REASONS: Record<string, string> = {
  stop: 'end_turn',
  tool_calls: 'tool_use',
  length: 'max_tokens',
};

interface CacheControl {
  type: 'ephemeral';
  ttl?: '1h';
}
interface TextPart {
  type: 'text';
  text: string;
  cache_control?: CacheControl;
}
interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
  /** Gemini only: `{ google: { thought_signature } }` on a reply or a replayed tool call. */
  extra_content?: unknown;
}

interface ImagePart {
  type: 'image_url';
  image_url: { url: string };
  cache_control?: CacheControl;
}

/** Chat Completions message. */
export interface OaiMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | (TextPart | ImagePart)[] | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

/** Chat Completions params (superset across openai, openrouter and gemini). */
export type OaiParams = Record<string, unknown> & { messages: OaiMessage[] };

/** Chat Completions reply (fields used here). */
export interface OaiReply {
  choices: {
    message: { content?: string | null; tool_calls?: ToolCall[] | null };
    finish_reason?: string | null;
  }[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number } | null;
  } | null;
}

/** Minimal structural slice of the OpenAI SDK client. */
export interface OaiClient {
  chat: {
    completions: {
      stream(params: OaiParams): {
        finalChatCompletion(): Promise<OaiReply>;
        on(event: string, fn: () => void): unknown;
        abort(): void;
      };
    };
  };
  models: { list(): Promise<unknown> };
}

/** Options for {@link createOpenAICompatAdapter}. */
export interface OpenAICompatOptions {
  flavour: Flavour;
  createClient: (apiKey: string) => OaiClient;
  logger: { warn(obj: object, msg: string): void };
  idleTimeoutMs?: number;
  /** Cache lifetimes for OpenRouter `anthropic/` models (default 5m for both tiers). */
  cacheTtls?: CacheTtls;
}

function dataUrl(source: { media_type: string; data: string }): string {
  return `data:${source.media_type};base64,${source.data}`;
}

function textOf(blocks: ParamBlock[]): string {
  return blocks.map((b) => (b.type === 'text' ? b.text : '')).join('');
}

function assistantMessage(blocks: ParamBlock[], signed: boolean): OaiMessage {
  const text = textOf(blocks);
  const calls: ToolCall[] = [];
  const signatures = signed ? signaturesFor(blocks) : new Map<string, string>();
  for (const b of blocks) {
    if (b.type === 'tool_use') {
      const fn = { name: b.name, arguments: JSON.stringify(b.input) };
      calls.push({ id: b.id, type: 'function', function: fn, ...signatureField(signatures, b.id) });
    }
  }
  const msg: OaiMessage = { role: 'assistant', content: text === '' ? null : text };
  if (calls.length > 0) msg.tool_calls = calls;
  return msg;
}

/** The tool message of one tool result, plus a user message carrying its images (if any). */
function toolResultMessages(
  b: Extract<ParamBlock, { type: 'tool_result' }>,
  supportsImages: boolean,
): { tool: OaiMessage; images?: OaiMessage } {
  const parts = usableResultParts(b.content, supportsImages);
  const text = resultText(parts);
  const content = b.is_error ? `Error: ${text}` : text;
  const tool: OaiMessage = { role: 'tool', tool_call_id: b.tool_use_id, content };
  // Tool messages are text-only, so images follow as a user message.
  const imageParts: ImagePart[] = parts.flatMap((p) =>
    p.type === 'image'
      ? [{ type: 'image_url' as const, image_url: { url: dataUrl(p.source) } }]
      : [],
  );
  if (imageParts.length === 0) return { tool };
  const lead: TextPart = { type: 'text', text: `Image returned by tool call ${b.tool_use_id}:` };
  return { tool, images: { role: 'user', content: [lead, ...imageParts] } };
}

function userMessages(blocks: ParamBlock[], supportsImages: boolean): OaiMessage[] {
  const out: OaiMessage[] = [];
  const images: OaiMessage[] = [];
  for (const b of blocks) {
    if (b.type !== 'tool_result') continue;
    const msgs = toolResultMessages(b, supportsImages);
    out.push(msgs.tool);
    if (msgs.images !== undefined) images.push(msgs.images);
  }
  out.push(...images);
  const text = textOf(blocks);
  if (text !== '') out.push({ role: 'user', content: text });
  return out;
}

/**
 * Translate Anthropic-shaped messages to Chat Completions messages.
 * @param messages - neutral messages.
 * @param supportsImages - false replaces tool-result images with a text placeholder.
 * @param signed - true sends the Gemini thought signatures kept on an assistant turn back on its
 *   tool calls; every other provider's reasoning blocks are never sent.
 * @returns Chat Completions messages (without system messages).
 */
export function toOaiMessages(
  messages: NeutralMessage[],
  supportsImages = false,
  signed = false,
): OaiMessage[] {
  return messages.flatMap((m): OaiMessage[] => {
    if (typeof m.content === 'string') return [{ role: m.role, content: m.content }];
    return m.role === 'assistant'
      ? [assistantMessage(m.content, signed)]
      : userMessages(m.content, supportsImages);
  });
}

/** Explicit cache breakpoints for one request; `context` is unset when context stays uncached. */
interface CachePlan {
  system: CacheControl;
  context?: CacheControl;
  last: CacheControl;
}

function control(ttl: CacheTtl): CacheControl {
  return ttl === '1h' ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' };
}

/**
 * OpenRouter `anthropic/` models take Anthropic's two-tier ttl (stable before conversation);
 * `google/` models take plain breakpoints (Gemini ttl is fixed and only the last one is used).
 */
function cachePlan(flavour: Flavour, model: string, ttls: CacheTtls): CachePlan | undefined {
  if (flavour !== 'openrouter') return undefined;
  if (model.startsWith('anthropic/')) {
    const t = cacheTiers(ttls);
    return { system: control(t.stable), context: control(t.stable), last: control(t.conversation) };
  }
  if (!OPENROUTER_CACHE_PREFIXES.some((p) => model.startsWith(p))) return undefined;
  return { system: control('5m'), last: control('5m') };
}

function markLast(messages: OaiMessage[], cache: CacheControl): void {
  const last = messages[messages.length - 1];
  if (last === undefined) return;
  if (typeof last.content === 'string' && last.content !== '') {
    last.content = [{ type: 'text', text: last.content, cache_control: cache }];
  } else if (Array.isArray(last.content) && last.content.length > 0) {
    const parts = last.content.map((p) => ({ ...p }));
    const tail = parts[parts.length - 1];
    if (tail !== undefined) tail.cache_control = cache;
    last.content = parts;
  }
}

function cachedText(text: string, cache: CacheControl | undefined): OaiMessage['content'] {
  return cache === undefined ? text : [{ type: 'text', text, cache_control: cache }];
}

function systemMessages(req: ProviderRequest, plan: CachePlan | undefined): OaiMessage[] {
  const out: OaiMessage[] = [];
  if (req.system !== '') {
    out.push({ role: 'system', content: cachedText(req.system, plan?.system) });
  }
  if (req.context !== '') {
    out.push({ role: 'system', content: cachedText(req.context, plan?.context) });
  }
  return out;
}

function toolDefs(req: ProviderRequest): unknown[] {
  return req.tools.map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.input_schema },
  }));
}

/**
 * Build Chat Completions params for a flavour.
 * @param flavour - openai, openrouter or gemini.
 * @param req - neutral request.
 * @param ttls - cache lifetimes for OpenRouter `anthropic/` models.
 * @returns SDK params.
 */
export function buildOaiParams(
  flavour: Flavour,
  req: ProviderRequest,
  ttls: CacheTtls = DEFAULT_TTLS,
): OaiParams {
  const plan = cachePlan(flavour, req.model, ttls);
  const conversation = toOaiMessages(
    req.messages,
    req.supportsImages === true,
    flavour === 'gemini',
  );
  if (plan !== undefined) markLast(conversation, plan.last);
  const params: OaiParams = {
    model: req.model,
    messages: [...systemMessages(req, plan), ...conversation],
    stream_options: { include_usage: true },
    ...effortParams(flavour, req),
  };
  if (req.tools.length > 0) params.tools = toolDefs(req);
  return Object.assign(params, limitParams(flavour, req));
}

function parseArgs(call: ToolCall, logger: OpenAICompatOptions['logger']): unknown {
  try {
    const parsed: unknown = JSON.parse(call.function.arguments);
    if (typeof parsed === 'object' && parsed !== null) return parsed;
  } catch {
    // fall through to the warning below
  }
  logger.warn({ tool: call.function.name }, 'unparseable tool call arguments');
  return {};
}

/** A tool call as a tool_use block, followed by its Gemini thought signature when `signed`. */
function callBlocks(
  call: ToolCall,
  logger: OpenAICompatOptions['logger'],
  signed: boolean,
): ReplyBlock[] {
  const input = parseArgs(call, logger);
  const use: ReplyBlock = { type: 'tool_use', id: call.id, name: call.function.name, input };
  const signature = signed ? toSignatureBlock(call) : undefined;
  return signature === undefined ? [use] : [use, signature];
}

/**
 * Map a Chat Completions reply to the neutral reply.
 * @param reply - raw SDK reply.
 * @param logger - logger for warnings (never receives argument text).
 * @param signed - true keeps Gemini thought signatures as reasoning blocks (they come first).
 * @returns neutral reply.
 */
export function fromOaiReply(
  reply: OaiReply,
  logger: OpenAICompatOptions['logger'],
  signed = false,
): ProviderReply {
  const choice = reply.choices[0];
  const content: ReplyBlock[] = [];
  const text = choice?.message.content;
  if (typeof text === 'string' && text !== '') content.push({ type: 'text', text });
  for (const call of choice?.message.tool_calls ?? []) {
    content.push(...callBlocks(call, logger, signed));
  }
  const raw = choice?.finish_reason ?? '';
  const details = reply.usage?.prompt_tokens_details;
  return {
    content,
    stopReason: STOP_REASONS[raw] ?? raw,
    usage: {
      inputTokens: reply.usage?.prompt_tokens ?? 0,
      outputTokens: reply.usage?.completion_tokens ?? 0,
      cacheReadTokens: details?.cached_tokens ?? 0,
      cacheWriteTokens: details?.cache_write_tokens ?? 0,
    },
  };
}

/**
 * OpenRouter usage does not split cache writes by TTL, so when the request put a 1h breakpoint
 * on the stable prefix every write is counted as 1h: an upper bound, never an under-count.
 */
function withWriteTier(
  reply: ProviderReply,
  opts: OpenAICompatOptions,
  model: string,
): ProviderReply {
  const plan = cachePlan(opts.flavour, model, opts.cacheTtls ?? DEFAULT_TTLS);
  if (plan?.system.ttl !== '1h') return reply;
  return { ...reply, usage: { ...reply.usage, cacheWrite1hTokens: reply.usage.cacheWriteTokens } };
}

/**
 * The bearer api key of an api-key credential.
 * @param auth - the credential presented to the provider.
 * @returns the api key.
 * @throws Error for an OAuth credential.
 */
export function apiKeyOf(auth: ProviderAuth): string {
  if (auth.kind !== 'api_key') throw new Error('oauth credentials are not supported here');
  return auth.apiKey;
}

/** One streamed Chat Completions call; a cancelled request opens no stream, a cancel aborts it. */
async function generateStreamed(
  opts: OpenAICompatOptions,
  auth: ProviderAuth,
  req: ProviderRequest,
): Promise<ProviderReply> {
  req.signal?.throwIfAborted();
  const client = opts.createClient(apiKeyOf(auth));
  const stream = client.chat.completions.stream(buildOaiParams(opts.flavour, req, opts.cacheTtls));
  const idle = opts.idleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
  const watch = watchIdle(stream, ['connect', 'chunk'], idle);
  const release = abortOnSignal(req.signal, () => stream.abort());
  try {
    const final = await stream.finalChatCompletion();
    const reply = fromOaiReply(final, opts.logger, opts.flavour === 'gemini');
    return withWriteTier(reply, opts, req.model);
  } catch (err) {
    if (watch.stalled()) throw new StreamStalledError();
    throw withStreamStatus(err);
  } finally {
    release();
    watch.stop();
  }
}

/**
 * Create an OpenAI / OpenRouter / Gemini Chat Completions adapter.
 * @param opts - flavour, client factory and logger.
 * @returns the adapter.
 */
export function createOpenAICompatAdapter(opts: OpenAICompatOptions): ProviderAdapter {
  return {
    generate: (auth, req) => generateStreamed(opts, auth, req),
    async verify(auth) {
      await opts.createClient(apiKeyOf(auth)).models.list();
    },
  };
}
