import { createServer } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import { listenEphemeral } from '@magnet/service-kit/testing';

/** One request the fake provider received. `body` is the parsed JSON body (undefined for GET). */
export interface SeenRequest {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: Record<string, unknown> | undefined;
}

/** A running loopback fake provider. */
export interface FakeProvider {
  /** `http://127.0.0.1:<port>`; use it as every provider's base URL. */
  url: string;
  /** Every request received, in order. */
  requests: SeenRequest[];
  close(): Promise<void>;
}

/** Encodes `[event, data]` pairs as an SSE body (event name omitted when empty). */
function sseBody(events: [string, unknown][]): string {
  return events
    .map(([event, data]) => {
      const payload = typeof data === 'string' ? data : JSON.stringify(data);
      return `${event ? `event: ${event}\n` : ''}data: ${payload}\n\n`;
    })
    .join('');
}

/** A minimal valid Anthropic Messages stream that says "ok". */
const ANTHROPIC_STREAM = sseBody([
  [
    'message_start',
    {
      type: 'message_start',
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'm',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    },
  ],
  [
    'content_block_start',
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  ],
  [
    'content_block_delta',
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
  ],
  ['content_block_stop', { type: 'content_block_stop', index: 0 }],
  [
    'message_delta',
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 1 },
    },
  ],
  ['message_stop', { type: 'message_stop' }],
]);

const CHUNK = { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm' };

/** A minimal valid Chat Completions stream that says "ok". */
const CHAT_STREAM = sseBody([
  [
    '',
    {
      ...CHUNK,
      choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }],
    },
  ],
  ['', { ...CHUNK, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }],
  [
    '',
    { ...CHUNK, choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
  ],
  ['', '[DONE]'],
]);

/** A minimal valid ChatGPT Responses stream that says "ok". */
const RESPONSES_STREAM = sseBody([
  [
    '',
    {
      type: 'response.output_item.done',
      item: { type: 'message', content: [{ type: 'output_text', text: 'ok' }] },
    },
  ],
  [
    '',
    {
      type: 'response.completed',
      response: { usage: { input_tokens: 1, output_tokens: 1 } },
    },
  ],
]);

/** A minimal valid Gemini Interactions stream that says "ok". */
const GEMINI_STREAM = sseBody([
  ['step.start', { event_type: 'step.start', index: 0, step: { type: 'model_output' } }],
  ['step.delta', { event_type: 'step.delta', index: 0, delta: { type: 'text', text: 'ok' } }],
  ['step.stop', { event_type: 'step.stop', index: 0 }],
  [
    'interaction.completed',
    {
      event_type: 'interaction.completed',
      interaction: {
        status: 'completed',
        usage: { total_input_tokens: 1, total_output_tokens: 1 },
      },
    },
  ],
]);

/** What each endpoint answers with. */
const STREAMS: Readonly<Record<string, string>> = {
  'POST /v1/messages': ANTHROPIC_STREAM,
  'POST /v1/chat/completions': CHAT_STREAM,
  'POST /chat/completions': CHAT_STREAM,
  'POST /codex/responses': RESPONSES_STREAM,
  'POST /v1beta/interactions': GEMINI_STREAM,
};

/**
 * Start a loopback fake provider (no keys, no internet): it records every request body and
 * answers the Anthropic, OpenAI, OpenRouter, ChatGPT and Gemini generate endpoints with a minimal valid
 * stream, and `GET /models` (the OpenRouter catalogue) with `openrouterModels`. An unknown
 * endpoint answers 404, so a request to a path the adapter should not use fails the test.
 * @param openrouterModels - the `data` of the OpenRouter `GET /models` reply.
 * @returns the fake provider; call `close()` when done.
 */
export async function startFakeProvider(openrouterModels: unknown[] = []): Promise<FakeProvider> {
  const requests: SeenRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const method = req.method ?? '';
      const path = (req.url ?? '').split('?')[0] ?? '';
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw === '' ? undefined : (JSON.parse(raw) as Record<string, unknown>);
      requests.push({ method, path, headers: req.headers, body });
      const stream = STREAMS[`${method} ${path}`];
      if (stream !== undefined) {
        res.setHeader('content-type', 'text/event-stream');
        res.end(stream);
      } else if (method === 'GET' && path === '/v1beta/models') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ models: [] }));
      } else if (method === 'GET' && path === '/models') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ data: openrouterModels }));
      } else {
        res.statusCode = 404;
        res.end('{}');
      }
    });
  });
  const listening = await listenEphemeral(server);
  return { url: listening.url, requests, close: listening.close };
}
