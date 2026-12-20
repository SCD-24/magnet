import type { ProviderName, ScriptStep } from './model-e2e-stub-harness.js';

const DEFAULT_INPUT_TOKENS = 10;
const DEFAULT_OUTPUT_TOKENS = 5;
const MESSAGE_ID = 'msg_stub';
const CHUNK_ID = 'chatcmpl-stub';
const CHUNK_CREATED = 1;
const BLOCK_INDEX = 0;

type SseEvent = [name: string, data: unknown];

interface Resolved {
  text: string;
  input: number;
  output: number;
  cacheRead: number;
  call: ScriptStep['toolCall'];
}

function resolve(provider: ProviderName, step: ScriptStep): Resolved {
  return {
    text: step.text ?? `stub reply from ${provider}`,
    input: step.inputTokens ?? DEFAULT_INPUT_TOKENS,
    output: step.outputTokens ?? DEFAULT_OUTPUT_TOKENS,
    cacheRead: step.cacheReadTokens ?? 0,
    call: step.toolCall,
  };
}

function sseBody(events: SseEvent[]): string {
  return events
    .map(([name, data]) => {
      const payload = typeof data === 'string' ? data : JSON.stringify(data);
      return `${name === '' ? '' : `event: ${name}\n`}data: ${payload}\n\n`;
    })
    .join('');
}

function anthropicBlock(r: Resolved): SseEvent[] {
  const call = r.call;
  const block = call
    ? { type: 'tool_use', id: call.id, name: call.name, input: {} }
    : { type: 'text', text: '' };
  const delta = call
    ? { type: 'input_json_delta', partial_json: call.arguments }
    : { type: 'text_delta', text: r.text };
  return [
    [
      'content_block_start',
      { type: 'content_block_start', index: BLOCK_INDEX, content_block: block },
    ],
    ['content_block_delta', { type: 'content_block_delta', index: BLOCK_INDEX, delta }],
    ['content_block_stop', { type: 'content_block_stop', index: BLOCK_INDEX }],
  ];
}

function anthropicMessageStart(model: string, r: Resolved): unknown {
  return {
    id: MESSAGE_ID,
    type: 'message',
    role: 'assistant',
    model,
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: {
      input_tokens: r.input,
      output_tokens: 0,
      cache_read_input_tokens: r.cacheRead,
      cache_creation_input_tokens: 0,
    },
  };
}

export function anthropicSse(model: string, step: ScriptStep): string {
  const r = resolve('anthropic', step);
  const stop = { stop_reason: r.call ? 'tool_use' : 'end_turn', stop_sequence: null };
  return sseBody([
    ['message_start', { type: 'message_start', message: anthropicMessageStart(model, r) }],
    ...anthropicBlock(r),
    ['message_delta', { type: 'message_delta', delta: stop, usage: { output_tokens: r.output } }],
    ['message_stop', { type: 'message_stop' }],
  ]);
}

function chatDelta(r: Resolved): unknown {
  const call = r.call;
  if (call === undefined) return { role: 'assistant', content: r.text };
  const fn = { name: call.name, arguments: call.arguments };
  return {
    role: 'assistant',
    tool_calls: [{ index: BLOCK_INDEX, id: call.id, type: 'function', function: fn }],
  };
}

export function chatCompletionsSse(
  provider: ProviderName,
  model: string,
  step: ScriptStep,
): string {
  const r = resolve(provider, step);
  const chunk = { id: CHUNK_ID, object: 'chat.completion.chunk', created: CHUNK_CREATED, model };
  const finish = r.call ? 'tool_calls' : 'stop';
  const usage = {
    prompt_tokens: r.input,
    completion_tokens: r.output,
    total_tokens: r.input + r.output,
    prompt_tokens_details: { cached_tokens: r.cacheRead },
  };
  return sseBody([
    ['', { ...chunk, choices: [{ index: 0, delta: chatDelta(r), finish_reason: null }] }],
    ['', { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: finish }] }],
    ['', { ...chunk, choices: [], usage }],
    ['', '[DONE]'],
  ]);
}

export function generateSse(provider: ProviderName, model: string, step: ScriptStep): string {
  if (provider === 'anthropic') return anthropicSse(model, step);
  return chatCompletionsSse(provider, model, step);
}
