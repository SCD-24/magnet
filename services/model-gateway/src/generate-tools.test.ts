import { MODEL_CALL_TOOLS_MAX } from '@magnet/api-contract';
import { MessageRole, TaskClass } from '@magnet/guard-proto';
import type { GenerateRequest } from '@magnet/guard-proto';
import { Code } from '@connectrpc/connect';
import { describe, expect, it, vi } from 'vitest';
import { codeOf, lastRequest, okReply, req, setup } from './generate.test.helpers.js';

describe('Generate tools and validation', () => {
  it('accepts up to MODEL_CALL_TOOLS_MAX tools', async () => {
    const generate = vi.fn(async () => okReply);
    const { handler, adapters } = setup(generate);
    const tools = Array.from({ length: MODEL_CALL_TOOLS_MAX }, (_, i) => ({
      name: `t${i}`,
      description: '',
      inputSchemaJson: '{"type":"object"}',
    }));
    await handler(req({ tools } as Partial<GenerateRequest>));
    expect(lastRequest(adapters.anthropic.generate).tools).toHaveLength(MODEL_CALL_TOOLS_MAX);
  });

  it('maps tools and returns tool_use blocks with stop_reason', async () => {
    const generate = vi.fn(async () => ({
      ...okReply,
      content: [{ type: 'tool_use' as const, id: 'tu1', name: 'fs_read', input: { path: '/a' } }],
      stopReason: 'tool_use',
    }));
    const { handler, lines, adapters } = setup(generate);
    const tools = [{ name: 'fs_read', description: 'd', inputSchemaJson: '{"type":"object"}' }];
    const res = await handler(req({ tools } as Partial<GenerateRequest>));
    expect(lastRequest(adapters.anthropic.generate).tools).toEqual([
      { name: 'fs_read', description: 'd', input_schema: { type: 'object' } },
    ]);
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
    const generate = vi.fn(async () => okReply);
    const { handler, adapters } = setup(generate);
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
    expect(lastRequest(adapters.anthropic.generate).messages).toEqual([
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu1', name: 'x', input: { a: 1 } }],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok', is_error: true }],
      },
    ]);
  });

  it('maps tool_result parts (text and image) and prefers them over content', async () => {
    const generate = vi.fn(async () => okReply);
    const { handler, adapters } = setup(generate);
    const parts = [
      { part: { case: 'text', value: 'shot' } },
      { part: { case: 'image', value: { mediaType: 'image/png', dataBase64: 'AAAA' } } },
    ];
    const messages = [
      {
        role: MessageRole.USER,
        text: '',
        blocks: [
          {
            block: {
              case: 'toolResult',
              value: { toolUseId: 'tu1', content: 'ignored', isError: false, parts },
            },
          },
        ],
      },
    ];
    await handler(req({ messages } as unknown as Partial<GenerateRequest>));
    expect(lastRequest(adapters.anthropic.generate).messages).toEqual([
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tu1',
            content: [
              { type: 'text', text: 'shot' },
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
            ],
            is_error: false,
          },
        ],
      },
    ]);
  });

  it('rejects bad tool schema, bad tool name, too many tools, bad input_json', async () => {
    const { handler } = setup(vi.fn());
    const tool = (name: string, s = '{}') => ({ name, description: '', inputSchemaJson: s });
    const many = Array.from({ length: MODEL_CALL_TOOLS_MAX + 1 }, (_, i) => tool(`t${i}`));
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
      const p = handler(req(c as unknown as Partial<GenerateRequest>));
      expect(await codeOf(p)).toBe(Code.InvalidArgument);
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
      expect(await codeOf(handler(bad))).toBe(Code.InvalidArgument);
    }
  });
});
