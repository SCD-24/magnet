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

export interface AnthropicParams extends AnthropicEffortParams {
  model: string;
  system?: SystemBlock[];
  messages: { role: 'user' | 'assistant'; content: string | CachedBlock[] }[];
  tools?: CachedTool[];
}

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
    cache_creation?: {
      ephemeral_5m_input_tokens?: number | null;
      ephemeral_1h_input_tokens?: number | null;
    } | null;
  };
}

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

export const ANTHROPIC_OAUTH_BETA = 'oauth-2025-04-20';

export const ANTHROPIC_API_VERSION = '2023-06-01';

const byteSink = new AsyncLocalStorage<() => void>();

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

export interface AnthropicOptions {
  createClient: (auth: ProviderAuth) => AnthropicClient;
  cacheTtl?: CacheTtl;
  cacheTtlStable?: CacheTtl;
  idleTimeoutMs?: number;
  contentTimeoutMs?: number;
}

function control(ttl: CacheTtl): CacheControl {
  return ttl === '1h' ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' };
}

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
  if (tail !== undefined && !isThinking(tail)) tail.cache_control = control(ttl);
  last.content = blocks;
  return out;
}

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
