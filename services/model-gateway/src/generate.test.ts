import { Code, ConnectError } from '@connectrpc/connect';
import { MessageRole, TaskClass } from '@magnet/guard-proto';
import type { GenerateRequest } from '@magnet/guard-proto';
import { describe, expect, it, vi } from 'vitest';
import { BACKOFF_BASE_MS, DEFAULT_MAX_TOKENS, MAX_RETRIES, createGenerate } from './generate.js';

const ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const KEY = 'sk-ant-secret';

const okReply = {
  content: [
    { type: 'text', text: 'Hello' },
    { type: 'thinking' },
    { type: 'text', text: ' world' },
  ],
  stop_reason: 'end_turn',
  usage: { input_tokens: 7, output_tokens: 3 },
};

function req(over: Partial<GenerateRequest> = {}): GenerateRequest {
  return {
    userId: ID,
    agentId: ID,
    taskId: '',
    taskClass: TaskClass.COORDINATOR,
    system: 'sys',
    maxTokens: 0,
    messages: [{ role: MessageRole.USER, text: 'secret prompt' }],
    ...over,
  } as GenerateRequest;
}

function setup(create: ReturnType<typeof vi.fn>) {
  const lines: string[] = [];
  const log = (o: object, m: string): void => void lines.push(JSON.stringify({ o, m }));
  const vault = { getApiKey: vi.fn(async () => KEY), invalidate: vi.fn() };
  const sleep = vi.fn(async () => undefined);
  const createClient = vi.fn(() => ({ messages: { create } }));
  const handler = createGenerate({
    vault,
    models: { frontier: 'big', cheap: 'small' },
    createClient,
    sleep,
    logger: { info: log, warn: log },
  });
  return { handler, vault, sleep, lines };
}

const httpErr = (status: number): Error => Object.assign(new Error('x'), { status });

describe('Generate', () => {
  it('succeeds, maps model and defaults max_tokens, logs no prompt/key', async () => {
    const create = vi.fn(async () => okReply);
    const { handler, lines } = setup(create);
    const res = await handler(req());
    expect(res).toEqual({
      text: 'Hello world',
      model: 'big',
      inputTokens: 7,
      outputTokens: 3,
      blocks: [
        { block: { case: 'text', value: 'Hello' } },
        { block: { case: 'text', value: ' world' } },
      ],
      stopReason: 'end_turn',
    });
    expect(create).toHaveBeenCalledWith({
      model: 'big',
      system: 'sys',
      max_tokens: DEFAULT_MAX_TOKENS,
      messages: [{ role: 'user', content: 'secret prompt' }],
    });
    expect(lines.join('')).not.toMatch(/secret prompt|sk-ant/);
  });

  it('uses the cheap model for TRIAGE', async () => {
    const { handler } = setup(vi.fn(async () => okReply));
    expect((await handler(req({ taskClass: TaskClass.TRIAGE }))).model).toBe('small');
  });

  it('retries 5xx then succeeds', async () => {
    const create = vi.fn().mockRejectedValueOnce(httpErr(503)).mockResolvedValue(okReply);
    const { handler, sleep } = setup(create);
    await handler(req());
    expect(create).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(BACKOFF_BASE_MS);
  });

  it('maps exhausted 429 to ResourceExhausted and 5xx to Unavailable', async () => {
    const limited = setup(vi.fn().mockRejectedValue(httpErr(429)));
    const e1 = await limited.handler(req()).catch((e: unknown) => e);
    expect(ConnectError.from(e1).code).toBe(Code.ResourceExhausted);
    expect(limited.sleep).toHaveBeenCalledTimes(MAX_RETRIES);
    const down = setup(vi.fn().mockRejectedValue(httpErr(500)));
    const e2 = await down.handler(req()).catch((e: unknown) => e);
    expect(ConnectError.from(e2).code).toBe(Code.Unavailable);
  });

  it('invalidates the vault cache on 401 and retries once', async () => {
    const create = vi.fn().mockRejectedValueOnce(httpErr(401)).mockResolvedValue(okReply);
    const { handler, vault } = setup(create);
    await handler(req());
    expect(vault.invalidate).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(2);
    const again = setup(vi.fn().mockRejectedValue(httpErr(401)));
    const e = await again.handler(req()).catch((x: unknown) => x);
    expect(ConnectError.from(e).code).toBe(Code.Unavailable);
  });

  it('maps tools and returns tool_use blocks with stop_reason', async () => {
    const create = vi.fn(async () => ({
      content: [{ type: 'tool_use', id: 'tu1', name: 'fs_read', input: { path: '/a' } }],
      stop_reason: 'tool_use',
      usage: { input_tokens: 1, output_tokens: 2 },
    }));
    const { handler, lines } = setup(create);
    const tools = [{ name: 'fs_read', description: 'd', inputSchemaJson: '{"type":"object"}' }];
    const res = await handler(req({ tools } as Partial<GenerateRequest>));
    expect((create.mock.calls[0] as unknown[] | undefined)?.[0]).toMatchObject({
      tools: [{ name: 'fs_read', description: 'd', input_schema: { type: 'object' } }],
    });
    expect(res.stopReason).toBe('tool_use');
    expect(res.text).toBe('');
    expect(res.blocks).toEqual([
      {
        block: {
          case: 'toolUse',
          value: { id: 'tu1', name: 'fs_read', inputJson: '{"path":"/a"}' },
        },
      },
    ]);
    expect(lines.join('')).not.toMatch(/\/a/);
  });

  it('maps tool_use and tool_result blocks into array content', async () => {
    const create = vi.fn(async () => okReply);
    const { handler } = setup(create);
    const messages = [
      {
        role: MessageRole.ASSISTANT,
        text: 'ignored',
        blocks: [
          { block: { case: 'toolUse', value: { id: 'tu1', name: 'x', inputJson: '{"a":1}' } } },
        ],
      },
      {
        role: MessageRole.USER,
        text: '',
        blocks: [
          {
            block: {
              case: 'toolResult',
              value: { toolUseId: 'tu1', content: 'ok', isError: true },
            },
          },
        ],
      },
    ];
    await handler(req({ messages } as unknown as Partial<GenerateRequest>));
    expect((create.mock.calls[0] as unknown[] | undefined)?.[0]).toMatchObject({
      messages: [
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tu1', name: 'x', input: { a: 1 } }],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok', is_error: true }],
        },
      ],
    });
  });

  it('rejects bad tool schema, bad tool name, too many tools, bad input_json', async () => {
    const { handler } = setup(vi.fn());
    const tool = (name: string, s = '{}') => ({ name, description: '', inputSchemaJson: s });
    const many = Array.from({ length: 65 }, (_, i) => tool(`t${i}`));
    const badUse = {
      role: MessageRole.USER,
      text: '',
      blocks: [{ block: { case: 'toolUse', value: { id: 'i', name: 'n', inputJson: '{' } } }],
    };
    const cases = [
      { tools: [tool('ok', '{nope')] },
      { tools: [tool('ok', '{}')] },
      { tools: [tool('ok', '[]')] },
      { tools: [tool('bad name', '{"type":"object"}')] },
      { tools: many },
      { messages: [badUse] },
    ];
    for (const c of cases) {
      const e = await handler(req(c as unknown as Partial<GenerateRequest>)).catch(
        (x: unknown) => x,
      );
      expect(ConnectError.from(e).code).toBe(Code.InvalidArgument);
    }
  });

  it('rejects bad ids, unspecified class and empty messages', async () => {
    const { handler } = setup(vi.fn());
    for (const bad of [
      req({ userId: 'nope' }),
      req({ agentId: '' }),
      req({ taskClass: TaskClass.UNSPECIFIED }),
      req({ messages: [] }),
    ]) {
      const e = await handler(bad).catch((x: unknown) => x);
      expect(ConnectError.from(e).code).toBe(Code.InvalidArgument);
    }
  });
});
