import { EventEmitter } from 'node:events';
import { abortOnSignal } from './abort.js';
import { buildGeminiBody } from './gemini-interactions-request.js';
import { InteractionFolder, SseParser } from './gemini-interactions-stream.js';
import type { FoldLogger, SseMessage } from './gemini-interactions-stream.js';
import { validateGeminiOrigin } from './gemini-interactions-url.js';
import {
  DEFAULT_STREAM_CONTENT_TIMEOUT_MS,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  StreamStalledError,
  watchIdle,
} from './stream-idle.js';
import type { StallDetails } from './stream-idle.js';
import type { ProviderAdapter, ProviderAuth, ProviderReply, ProviderRequest } from './types.js';

export const GEMINI_API_REVISION = '2026-05-20';

export const GEMINI_VERIFY_TIMEOUT_MS = 10_000;

const HTTP_BAD_REQUEST = 400;
const HTTP_PAYLOAD_TOO_LARGE = 413;
const HTTP_UNPROCESSABLE = 422;
export const MAX_ERROR_BODY_BYTES = 8192;
export const MAX_RESPONSE_BYTES = 67_108_864;
const CONTEXT_TOO_LONG_TEXT = /token count|too long|context window|maximum number of tokens/i;
const CONTEXT_LENGTH_CODE = 'context_length_exceeded';

export interface GeminiInteractionsOptions {
  baseUrl: string;
  fetch?: typeof fetch;
  logger?: FoldLogger;
  idleTimeoutMs?: number;
  contentTimeoutMs?: number;
  maxResponseBytes?: number;
}

function keyOf(auth: ProviderAuth): string {
  if (auth.kind !== 'api_key') throw new Error('oauth credentials are not supported here');
  return auth.apiKey;
}

function headersFor(key: string, json: boolean): Record<string, string> {
  const h: Record<string, string> = {
    'x-goog-api-key': key,
    'Api-Revision': GEMINI_API_REVISION,
  };
  if (json) {
    h['Content-Type'] = 'application/json';
    h.Accept = 'text/event-stream';
  }
  return h;
}

function connectionError(): Error {
  return Object.assign(new Error('model provider connection failed'), {
    name: 'APIConnectionError',
  });
}

async function errorBodyPrefix(res: Response): Promise<string> {
  if (res.body === null) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < MAX_ERROR_BODY_BYTES) {
      const r = await reader.read();
      if (r.done) break;
      chunks.push(r.value);
      size += r.value.byteLength;
    }
  } catch {}
  await reader.cancel().catch(() => undefined);
  const all = new Uint8Array(Math.min(size, MAX_ERROR_BODY_BYTES));
  let at = 0;
  for (const c of chunks) {
    const part = c.subarray(0, all.length - at);
    all.set(part, at);
    at += part.length;
  }
  return new TextDecoder().decode(all);
}

async function statusFailure(res: Response): Promise<Error> {
  const refused = [HTTP_BAD_REQUEST, HTTP_PAYLOAD_TOO_LARGE, HTTP_UNPROCESSABLE];
  const tooLong =
    refused.includes(res.status) && CONTEXT_TOO_LONG_TEXT.test(await errorBodyPrefix(res));
  if (!tooLong) await res.body?.cancel().catch(() => undefined);
  const extra = tooLong ? { code: CONTEXT_LENGTH_CODE } : {};
  return Object.assign(new Error(`model provider request failed (HTTP ${String(res.status)})`), {
    status: res.status,
    headers: res.headers,
    ...extra,
  });
}

interface Call {
  controller: AbortController;
  events: EventEmitter & { abort(): void };
}

function newCall(): Call {
  const controller = new AbortController();
  const events = Object.assign(new EventEmitter(), { abort: () => controller.abort() });
  return { controller, events };
}

function foldMessages(messages: SseMessage[], call: Call, folder: InteractionFolder): void {
  for (const message of messages) {
    if (message.data === '[DONE]') continue;
    folder.handle(parseEvent(message.data));
    call.events.emit('content');
  }
}

async function readStream(
  res: Response,
  call: Call,
  folder: InteractionFolder,
  touch: () => void,
  maxBytes: number,
) {
  if (res.body === null) throw connectionError();
  let total = 0;
  const parser = new SseParser();
  const decoder = new TextDecoder();
  const reader = res.body.getReader();
  try {
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      total += r.value.byteLength;
      if (total > maxBytes) throw new Error('model provider response too large');
      touch();
      foldMessages(parser.push(decoder.decode(r.value, { stream: true })), call, folder);
    }
  } catch (err) {
    await reader.cancel().catch(() => undefined);
    throw err;
  }
}

function parseEvent(data: string): unknown {
  try {
    return JSON.parse(data) as unknown;
  } catch {
    return undefined;
  }
}

async function post(
  opts: GeminiInteractionsOptions,
  auth: ProviderAuth,
  req: ProviderRequest,
  call: Call,
): Promise<Response> {
  const body = JSON.stringify(buildGeminiBody(req));
  const res = await (opts.fetch ?? fetch)(`${opts.baseUrl}/v1beta/interactions`, {
    method: 'POST',
    headers: headersFor(keyOf(auth), true),
    body,
    redirect: 'error',
    signal: call.controller.signal,
  }).catch(() => {
    throw connectionError();
  });
  if (!res.ok) throw await statusFailure(res);
  return res;
}

function failureOf(err: unknown, stall: StallDetails | undefined, taskId: string): unknown {
  if (stall !== undefined) return new StreamStalledError({ ...stall, taskId });
  return err instanceof Error && err.name === 'AbortError' ? connectionError() : err;
}

async function generateStreamed(
  opts: GeminiInteractionsOptions,
  auth: ProviderAuth,
  req: ProviderRequest,
): Promise<ProviderReply> {
  req.signal?.throwIfAborted();
  const call = newCall();
  const idleMs = opts.idleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
  const contentMs = opts.contentTimeoutMs ?? DEFAULT_STREAM_CONTENT_TIMEOUT_MS;
  const watch = watchIdle(call.events, ['content'], { idleMs, contentMs });
  const release = abortOnSignal(req.signal, () => call.controller.abort());
  const folder = new InteractionFolder(opts.logger);
  try {
    const res = await post(opts, auth, req, call);
    watch.touch();
    await readStream(res, call, folder, watch.touch, opts.maxResponseBytes ?? MAX_RESPONSE_BYTES);
    if (!folder.completed) throw connectionError();
    return folder.result();
  } catch (err) {
    throw failureOf(err, watch.details(), req.taskId);
  } finally {
    release();
    watch.stop();
  }
}

async function verifyKey(opts: GeminiInteractionsOptions, auth: ProviderAuth): Promise<void> {
  const res = await (opts.fetch ?? fetch)(`${opts.baseUrl}/v1beta/models?pageSize=1`, {
    method: 'GET',
    headers: headersFor(keyOf(auth), false),
    redirect: 'error',
    signal: AbortSignal.timeout(GEMINI_VERIFY_TIMEOUT_MS),
  }).catch(() => {
    throw connectionError();
  });
  if (!res.ok) throw await statusFailure(res);
  await res.body?.cancel().catch(() => undefined);
}

export function createGeminiInteractionsAdapter(opts: GeminiInteractionsOptions): ProviderAdapter {
  const checked = { ...opts, baseUrl: validateGeminiOrigin(opts.baseUrl) };
  return {
    generate: (auth, req) => generateStreamed(checked, auth, req),
    verify: (auth) => verifyKey(checked, auth),
  };
}
