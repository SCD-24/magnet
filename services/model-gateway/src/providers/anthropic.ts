import { AsyncLocalStorage } from 'node:async_hooks';
import { abortOnSignal } from './abort.js';
import { anthropicEffortParams, toReasoningReply, toThinkingParam } from './anthropic-reasoning.js';
import type { AnthropicEffortParams, ThinkingParam } from './anthropic-reasoning.js';
import { withStreamStatus } from './stream-error.js';
import type { IdleLimits } from './stream-idle.js';
import {
  DEFAULT_STREAM_CONTENT_TIMEOUT_MS,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  StreamStalledError,
  watchIdle,
} from './stream-idle.js';
import type {
  CacheTtl,
  CacheTtls,
  NeutralMessage,
  NeutralTool,
  ParamBlock,
  ProviderAdapter,
  ProviderAuth,
  ProviderReply,
  ProviderRequest,
  ReplyBlock,
} from './types.js';
import { cacheTiers, usableResultParts } from './types.js';

export type { CacheTtl, CacheTtls } from './types.js';

interface CacheControl {
  type: 'ephemeral';
  ttl?: '1h';
}

type CachedTool = NeutralTool & { cache_control?: CacheControl; eager_input_streaming: true };
type WireBlock = Exclude<ParamBlock, { type: 'reasoning' }> | ThinkingParam;
type CachedBlock = WireBlock & { cache_control?: CacheControl };
type SystemBlock = { type: 'text'; text: string; cache_control?: CacheControl };

/** Parameters sent to the Anthropic Messages API. */
export interface AnthropicParams extends AnthropicEffortParams {
  model: string;
  system?: SystemBlock[];
  messages: { role: 'user' | 'assistant'; content: string | CachedBlock[] }[];
  tools?: CachedTool[];
}

/** Reply from the Anthropic Messages API (fields used here). */
export interface AnthropicReply {
  content: {
    type: string;
    text?: string;
    id?: string;
    name?: string;
    input?: unknown;
    thinking?: string;
    signature?: string;
    data?: string;
  }[];
  stop_reason?: string | null;
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_creation_input_tokens?: number | null;
    cache_read_input_tokens?: number | null;
    /** Cache writes per TTL; their sum is cache_creation_input_tokens. */
    cache_creation?: {
      ephemeral_5m_input_tokens?: number | null;
      ephemeral_1h_input_tokens?: number | null;
    } | null;
  };
}

/** Minimal structural slice of the Anthropic SDK client. */
export interface AnthropicClient {
  messages: {
    stream(params: AnthropicParams): {
      finalMessage(): Promise<AnthropicReply>;
      on(event: string, fn: () => void): unknown;
      abort(): void;
    };
  };
  models: { list(): Promise<unknown> };
}

/** Beta header required for OAuth (subscription) bearer tokens. */
export const ANTHROPIC_OAUTH_BETA = 'oauth-2025-04-20';

/**
 * Messages API version sent on every request. Pinned because SDK 1.x defaults to a newer version
 * (and sends api keys as bearer tokens); the request and reply shapes here are for this one.
 */
export const ANTHROPIC_API_VERSION = '2023-06-01';

/** Byte sink of the `generate` call whose request is being made (see {@link byteObservingFetch}). */
const byteSink = new AsyncLocalStorage<() => void>();

/**
 * Fetch that reports every response chunk to the current call's watchdog. The SDK drops SSE `ping`
 * events before they reach any stream event, so response bytes are the only signal that a stream
 * which is only pinging is alive. Outside a `generate` call it is plain fetch.
 *
 * `redirect: 'error'` is forced: the request carries the api key or oauth token in a header, so a
 * redirect must never be followed to another host (same rule as the other provider calls).
 */
async function byteObservingFetch(
  input: Parameters<typeof fetch>[0],
  init?: RequestInit,
): Promise<Response> {
  const sink = byteSink.getStore();
  const res = await fetch(input, { ...init, redirect: 'error' });
  if (sink === undefined || res.body === null) return res;
  sink();
  const body = res.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        sink();
        controller.enqueue(chunk);
      },
    }),
  );
  return new Response(body, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
}

/**
 * SDK constructor options for a credential (no retries; the gateway owns retry policy).
 * An api key goes in `X-Api-Key` only: the SDK's own `Authorization: Bearer` header is removed.
 * @param auth - api key or oauth token.
 * @returns options for `new Anthropic(...)`.
 */
export function anthropicClientOptions(auth: ProviderAuth): Record<string, unknown> {
  if (auth.kind === 'oauth') {
    return {
      authToken: auth.accessToken,
      defaultHeaders: {
        'anthropic-beta': ANTHROPIC_OAUTH_BETA,
        'anthropic-version': ANTHROPIC_API_VERSION,
      },
      maxRetries: 0,
      fetch: byteObservingFetch,
    };
  }
  return {
    fetch: byteObservingFetch,
    apiKey: auth.apiKey,
    maxRetries: 0,
    defaultHeaders: {
      'X-Api-Key': auth.apiKey,
      Authorization: null,
      'anthropic-version': ANTHROPIC_API_VERSION,
    },
  };
}

/** Options for {@link createAnthropicAdapter}. */
export interface AnthropicOptions {
  createClient: (auth: ProviderAuth) => AnthropicClient;
  /** Lifetime of the last-message (conversation) breakpoint. */
  cacheTtl?: CacheTtl;
  /** Lifetime of the stable-prefix and context breakpoints; defaults to `cacheTtl`. */
  cacheTtlStable?: CacheTtl;
  /** Idle limit for response bytes of any kind (pings included); defaults to 2 minutes. */
  idleTimeoutMs?: number;
  /** Ceiling for time without a content event, whatever the bytes; defaults to 10 minutes. */
  contentTimeoutMs?: number;
}

function control(ttl: CacheTtl): CacheControl {
  return ttl === '1h' ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' };
}

/**
 * First system block on subscription (oauth) requests; names the caller as Magnet.
 * It carries no cache_control, so the cache breakpoint count is unchanged.
 */
export const MAGNET_IDENTITY_LINE = "You are Claude Code, Anthropic's official CLI for Claude.";

function systemBlocks(
  req: ProviderRequest,
  ttl: CacheTtl,
  authKind?: ProviderAuth['kind'],
): SystemBlock[] | undefined {
  const out: SystemBlock[] = [];
  if (authKind === 'oauth') out.push({ type: 'text', text: MAGNET_IDENTITY_LINE });
  if (req.system !== '') {
    out.push({ type: 'text', text: req.system, cache_control: control(ttl) });
  }
  if (req.context !== '') {
    out.push({ type: 'text', text: req.context, cache_control: control(ttl) });
  }
  return out.length > 0 ? out : undefined;
}

function toolsWithCache(req: ProviderRequest, ttl: CacheTtl): CachedTool[] | undefined {
  if (req.tools.length === 0) return undefined;
  const tools: CachedTool[] = req.tools.map((t) => ({ ...t, eager_input_streaming: true }));
  const last = tools[tools.length - 1];
  if (req.system === '' && last !== undefined) last.cache_control = control(ttl);
  return tools;
}

/** One block on the wire: reasoning back to its thinking block, images per the model's policy. */
function wireBlock(b: ParamBlock, supportsImages: boolean): WireBlock[] {
  if (b.type === 'reasoning') {
    const thinking = toThinkingParam(b);
    return thinking === undefined ? [] : [thinking];
  }
  if (b.type !== 'tool_result' || typeof b.content === 'string') return [b];
  return [{ ...b, content: usableResultParts(b.content, supportsImages) }];
}

function toWire(m: NeutralMessage, supportsImages: boolean): AnthropicParams['messages'][number] {
  if (typeof m.content === 'string') return { role: m.role, content: m.content };
  return { role: m.role, content: m.content.flatMap((b) => wireBlock(b, supportsImages)) };
}

const isThinking = (b: CachedBlock): boolean =>
  b.type === 'thinking' || b.type === 'redacted_thinking';

function withMessageCache(
  messages: NeutralMessage[],
  ttl: CacheTtl,
  supportsImages: boolean,
): AnthropicParams['messages'] {
  const out = messages.map((m) => toWire(m, supportsImages));
  const last = out[out.length - 1];
  if (last === undefined) return out;
  if (typeof last.content === 'string') {
    if (last.content === '') return out;
    last.content = [{ type: 'text', text: last.content, cache_control: control(ttl) }];
    return out;
  }
  const blocks: CachedBlock[] = last.content.map((b) => ({ ...b }));
  const tail = blocks[blocks.length - 1];
  // Thinking blocks take no cache_control.
  if (tail !== undefined && !isThinking(tail)) tail.cache_control = control(ttl);
  last.content = blocks;
  return out;
}

/**
 * Build Anthropic params with cache breakpoints (at most 3 used of the 4 allowed): system (or the
 * last tool when system is empty) and context on the stable tier, the last message on the
 * conversation tier, so longer-lived breakpoints always come first. A set effort adds the model's
 * effort control (see anthropicEffortParams); reasoning blocks go back as their thinking blocks.
 * @param req - neutral request.
 * @param ttl - one cache TTL for every breakpoint, or one per tier.
 * @param authKind - credential kind; 'oauth' prepends the uncached Magnet identity block.
 * @returns Messages API params.
 */
export function buildAnthropicParams(
  req: ProviderRequest,
  ttl: CacheTtl | CacheTtls,
  authKind?: ProviderAuth['kind'],
): AnthropicParams {
  const tiers = cacheTiers(ttl);
  const params: AnthropicParams = {
    model: req.model,
    ...anthropicEffortParams(req.model, req.maxTokens, req.effort, req.messages, req.modelMax),
    messages: withMessageCache(req.messages, tiers.conversation, req.supportsImages === true),
  };
  const system = systemBlocks(req, tiers.stable, authKind);
  if (system !== undefined) params.system = system;
  const tools = toolsWithCache(req, tiers.stable);
  if (tools !== undefined) params.tools = tools;
  return params;
}

function toReplyBlocks(content: AnthropicReply['content'], reasoned: boolean): ReplyBlock[] {
  const out: ReplyBlock[] = [];
  for (const b of content) {
    if (b.type === 'text') out.push({ type: 'text', text: b.text ?? '' });
    else if (b.type === 'tool_use') {
      out.push({ type: 'tool_use', id: b.id ?? '', name: b.name ?? '', input: b.input ?? {} });
    } else if (reasoned) {
      const reasoning = toReasoningReply(b);
      if (reasoning !== undefined) out.push(reasoning);
    }
  }
  return out;
}

/**
 * Map an Anthropic reply to the neutral reply (inputTokens includes cached tokens). Thinking
 * blocks come back as reasoning only for a request that set an effort: a model that thinks by
 * default would otherwise have its blocks carried into a history the caller may still edit.
 * @param reply - raw SDK reply.
 * @param reasoned - whether the request set an effort.
 * @returns neutral reply.
 */
export function fromAnthropicReply(reply: AnthropicReply, reasoned = false): ProviderReply {
  const write = reply.usage.cache_creation_input_tokens ?? 0;
  const read = reply.usage.cache_read_input_tokens ?? 0;
  const usage: ProviderReply['usage'] = {
    inputTokens: reply.usage.input_tokens + write + read,
    outputTokens: reply.usage.output_tokens,
    cacheReadTokens: read,
    cacheWriteTokens: write,
  };
  const split = reply.usage.cache_creation;
  if (split != null) usage.cacheWrite1hTokens = split.ephemeral_1h_input_tokens ?? 0;
  return {
    content: toReplyBlocks(reply.content, reasoned),
    stopReason: reply.stop_reason ?? '',
    usage,
  };
}

/** Open the Messages stream, reporting response bytes to `sink`; a cancelled request opens none. */
function openStream(
  client: AnthropicClient,
  ttl: CacheTtls,
  auth: ProviderAuth,
  req: ProviderRequest,
  sink: () => void,
): ReturnType<AnthropicClient['messages']['stream']> {
  req.signal?.throwIfAborted();
  const params = buildAnthropicParams(req, ttl, auth.kind);
  return byteSink.run(sink, () => client.messages.stream(params));
}

async function generateStreamed(
  opts: AnthropicOptions,
  limits: IdleLimits,
  ttl: CacheTtls,
  auth: ProviderAuth,
  req: ProviderRequest,
): Promise<ProviderReply> {
  let touch = (): void => undefined;
  const stream = openStream(opts.createClient(auth), ttl, auth, req, () => touch());
  const watch = watchIdle(stream, ['connect', 'streamEvent'], limits);
  touch = watch.touch;
  const release = abortOnSignal(req.signal, () => stream.abort());
  try {
    return fromAnthropicReply(await stream.finalMessage(), req.effort !== undefined);
  } catch (err) {
    const stall = watch.details();
    if (stall !== undefined) throw new StreamStalledError({ ...stall, taskId: req.taskId });
    throw withStreamStatus(err);
  } finally {
    release();
    watch.stop();
  }
}

/**
 * Create the Anthropic provider adapter.
 * @param opts - client factory and cache TTLs (conversation default 5m, stable default the same).
 * @returns the adapter.
 */
export function createAnthropicAdapter(opts: AnthropicOptions): ProviderAdapter {
  const conversation = opts.cacheTtl ?? '5m';
  const ttl: CacheTtls = { stable: opts.cacheTtlStable ?? conversation, conversation };
  const limits = {
    idleMs: opts.idleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS,
    contentMs: opts.contentTimeoutMs ?? DEFAULT_STREAM_CONTENT_TIMEOUT_MS,
  };
  return {
    generate: (auth, req) => generateStreamed(opts, limits, ttl, auth, req),
    async verify(auth) {
      await opts.createClient(auth).models.list();
    },
  };
}
