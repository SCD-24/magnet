import { EventEmitter } from 'node:events';
import { abortOnSignal } from './abort.js';
import { buildGeminiBody } from './gemini-interactions-request.js';
import { InteractionFolder, SseParser } from './gemini-interactions-stream.js';
import type { FoldLogger } from './gemini-interactions-stream.js';
import { validateGeminiOrigin } from './gemini-interactions-url.js';
import {
  DEFAULT_STREAM_CONTENT_TIMEOUT_MS,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  StreamStalledError,
  watchIdle,
} from './stream-idle.js';
import type { StallDetails } from './stream-idle.js';
import type { ProviderAdapter, ProviderAuth, ProviderReply, ProviderRequest } from './types.js';

/** Interactions API revision every request pins (response shapes below are for this one). */
export const GEMINI_API_REVISION = '2026-05-20';

/** Per-request timeout of the key check. */
export const GEMINI_VERIFY_TIMEOUT_MS = 10_000;

const HTTP_BAD_REQUEST = 400;
const HTTP_PAYLOAD_TOO_LARGE = 413;
const HTTP_UNPROCESSABLE = 422;
/** Most body bytes read from a refused request, only to recognise a prompt past the window. */
const MAX_ERROR_BODY_CHARS = 8192;
/** Gemini's wording for a prompt past the context window ("input token count ... exceeds"). */
const CONTEXT_TOO_LONG_TEXT = /token count|too long|context window|maximum number of tokens/i;
/** The code the gateway's retry logic reads as "prompt past the context window". */
const CONTEXT_LENGTH_CODE = 'context_length_exceeded';

/** Options for {@link createGeminiInteractionsAdapter}. */
export interface GeminiInteractionsOptions {
  /** API origin; validated so the key can only go to Gemini (or a loopback stub). */
  baseUrl: string;
  fetch?: typeof fetch;
  logger?: FoldLogger;
  idleTimeoutMs?: number;
  contentTimeoutMs?: number;
}

/** The api key of an api-key credential. */
function keyOf(auth: ProviderAuth): string {
  if (auth.kind !== 'api_key') throw new Error('oauth credentials are not supported here');
  return auth.apiKey;
}

/** The key goes in this header only, never in the URL or the body. */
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

/** A request that never got an HTTP answer; the gateway retries it (name matches the SDKs'). */
function connectionError(): Error {
  return Object.assign(new Error('model provider connection failed'), {
    name: 'APIConnectionError',
  });
}

/** Read a bounded prefix of a refused request's body; never throws. */
async function errorBodyPrefix(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, MAX_ERROR_BODY_CHARS);
  } catch {
    return '';
  }
}

/**
 * The failure of a non-2xx answer: a fixed message with the HTTP status and headers (for
 * Retry-After). The provider's text is only matched (a prompt past the context window gets the
 * code the gateway reads), never copied.
 */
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

/** One streamed call: its abort handle and the emitter the idle watchdog listens on. */
interface Call {
  controller: AbortController;
  events: EventEmitter & { abort(): void };
}

function newCall(): Call {
  const controller = new AbortController();
  const events = Object.assign(new EventEmitter(), { abort: () => controller.abort() });
  return { controller, events };
}

/** Read the SSE body to its end, folding events; every chunk is a liveness signal. */
async function readStream(res: Response, call: Call, folder: InteractionFolder, touch: () => void) {
  if (res.body === null) throw connectionError();
  const parser = new SseParser();
  const decoder = new TextDecoder();
  const reader = res.body.getReader();
  for (let r = await reader.read(); !r.done; r = await reader.read()) {
    touch();
    for (const message of parser.push(decoder.decode(r.value, { stream: true }))) {
      if (message.data === '[DONE]') continue;
      folder.handle(parseEvent(message.data));
      call.events.emit('content');
    }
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

/** The stall error when the watchdog fired, else the failure with an abort mapped to a retry. */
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
    await readStream(res, call, folder, watch.touch);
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

/**
 * Create the Gemini adapter (Interactions API over a thin fetch client). The api key is
 * sent in the `x-goog-api-key` header only, only to the validated base URL; errors carry the
 * HTTP status and never provider text or the key.
 * @param opts - base URL (validated), optional fetch, logger and stream limits.
 * @returns the adapter (api-key credentials only).
 * @throws Error when the base URL is not Gemini's origin or a loopback address.
 */
export function createGeminiInteractionsAdapter(opts: GeminiInteractionsOptions): ProviderAdapter {
  const checked = { ...opts, baseUrl: validateGeminiOrigin(opts.baseUrl) };
  return {
    generate: (auth, req) => generateStreamed(checked, auth, req),
    verify: (auth) => verifyKey(checked, auth),
  };
}
