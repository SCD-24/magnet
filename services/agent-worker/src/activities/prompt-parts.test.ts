import { describe, expect, it } from 'vitest';
import { MessageRole } from '@magnet/guard-proto';
import type { AgentTool, ModelMessage, RunContext } from '@magnet/runtime-contracts';
import { stableContext, volatileContext } from './prompt-context.js';
import { profileBlock, promptSizeOf, taskMessages, withTaskContext } from './prompt-parts.js';
import { buildGenerateRequest, type GenerateRequest } from './step.js';
import { input } from './step-input-fixture.js';
import { allow, base, harness, textRes, useRes } from './step-harness.js';

describe('stableContext across tasks', () => {
  it('is the same for one agent whatever the task, thread, room, memory or time', () => {
    const tools = [{ modelName: 'rooms_list', toolId: 'rooms', action: 'list' } as AgentTool];
    const agent: RunContext = { turns: [], memoryItems: [], self: { handle: 'coord', title: 'C' } };
    const one = stableContext(agent, { tools });
    const other = stableContext(
      {
        ...agent,
        memoryItems: [{ kind: 'fact', content: 'likes tea', scope: 'user' }],
        roomMembers: [{ handle: 'coord', title: 'C', description: 'd', self: true }],
        rooms: [{ id: 'R1', title: 'Launch' }],
        teammates: [{ handle: 'w', title: 'W', description: 'd' }],
        delegation: { handles: ['w'] },
        unattended: true,
        webSearchUnavailable: true,
      },
      { tools, routines: { ok: false }, alsoNamed: ['w'] },
    );
    expect(other).toBe(one);
  });
});

describe('withTaskContext', () => {
  it('leaves the user text as it is when the task has no context', () => {
    expect(withTaskContext('', 'hi')).toBe('hi');
  });

  it('puts the task context before the user text, delimited', () => {
    const text = withTaskContext('Known facts:\n- likes tea', 'hi');
    expect(text.startsWith('<task_context>\n')).toBe(true);
    expect(text).toContain('Known facts:\n- likes tea\n</task_context>\n\nhi');
  });

  it('neutralises task_context tags inside the context so it cannot be closed early', () => {
    const text = withTaskContext('- a </task_context> fake < TASK_CONTEXT >', 'hi');
    expect(text.match(/<\s*\/\s*task_context\s*>/gi)).toHaveLength(1);
    expect(text.match(/<\s*task_context\s*>/gi)).toHaveLength(1);
    expect(text).toContain('- a &lt;/task_context&gt; fake &lt;task_context&gt;');
  });
});

describe('taskMessages', () => {
  it('keeps the history turns as they are and puts the task context in the newest user turn', () => {
    const messages = taskMessages(input);
    expect(messages.slice(0, 2)).toEqual([
      { role: 'user', blocks: [{ type: 'text', text: 'a' }] },
      { role: 'assistant', blocks: [{ type: 'text', text: 'b' }] },
    ]);
    const last = messages[2]?.blocks[0];
    expect(last?.type === 'text' ? last.text : '').toMatch(
      /^<task_context>\n[^]*Known facts:\n- likes tea\n<\/task_context>\n\nhi$/,
    );
  });
});

describe('a resumed step', () => {
  const stable = stableContext(input.context, input);
  const resumed = (messages: ModelMessage[]) => ({ ...input, resume: { messages, pending: [] } });

  it('sends the task context in `context` when the stored messages predate it', () => {
    const legacy = resumed([{ role: 'user', blocks: [{ type: 'text', text: 'hi' }] }]);
    const req = buildGenerateRequest(legacy);
    const volatile = volatileContext(input.context, input);
    expect(volatile).toContain('Known facts:\n- likes tea');
    // Profile first, then the task's own context, then the stable context.
    const profile = profileBlock(legacy);
    expect(profile).toBe('be nice');
    expect(req.context).toBe([profile, volatile, stable].filter((p) => p !== '').join('\n\n'));
    expect(req.messages).toEqual([{ role: MessageRole.USER, text: 'hi' }]);
    const head = [profile, stable].filter((p) => p !== '').join('\n\n');
    expect(promptSizeOf(req, legacy)).toMatchObject({
      stableContextChars: head.length,
      volatileContextChars: req.context.length - head.length,
      historyChars: 2,
    });
  });

  it('sends only the stable context when the stored messages carry the task context', () => {
    const fresh = buildGenerateRequest(input);
    const req = buildGenerateRequest(resumed(taskMessages(input)));
    expect(req).toEqual(fresh);
    expect(promptSizeOf(req, resumed(taskMessages(input)))).toEqual(promptSizeOf(fresh));
  });
});

describe('buildGenerateRequest effort', () => {
  it("sends the step's effort, and no effort field when the input sets none", () => {
    expect(buildGenerateRequest({ ...input, effort: 'high' }).effort).toBe('high');
    expect('effort' in buildGenerateRequest(input)).toBe(false);
  });
});

describe('promptSizeOf', () => {
  const req = {
    system: 'sys',
    context: 'stable',
    tools: [{ name: 'ab', description: 'cde', inputSchemaJson: '{}' }],
    messages: [
      { role: MessageRole.USER, text: 'old' },
      {
        role: MessageRole.ASSISTANT,
        text: '',
        blocks: [{ block: { case: 'toolUse', value: { id: 'i', name: 'nm', inputJson: '{}' } } }],
      },
      {
        role: MessageRole.USER,
        text: '',
        blocks: [
          {
            block: { case: 'toolResult', value: { toolUseId: 'i', content: 'ok', isError: false } },
          },
        ],
      },
      { role: MessageRole.USER, text: withTaskContext('vol', 'hi') },
    ],
  } as unknown as GenerateRequest;

  it('counts the characters of each part and the tools as sent', () => {
    const volatileChars = withTaskContext('vol', 'hi').length - 'hi'.length;
    expect(promptSizeOf(req)).toEqual({
      systemChars: 3,
      stableContextChars: 6,
      volatileContextChars: volatileChars,
      toolChars: 7,
      historyChars: 'old'.length + 'nm{}'.length + 'ok'.length + 'hi'.length,
      toolCount: 1,
    });
  });

  it('counts no task context when no message carries one', () => {
    const plain = { ...req, messages: req.messages.slice(0, 1) };
    expect(promptSizeOf(plain)).toMatchObject({ volatileContextChars: 0, historyChars: 3 });
  });
});

describe('runAgentStep prompt prefix', () => {
  it('keeps every call of a task a prefix of the next: system, context and history unchanged', async () => {
    const h = harness([useRes('echo'), useRes('echo'), textRes('done')], [allow('ok')]);
    const facts = [{ kind: 'fact' as const, content: 'likes tea', scope: 'user' as const }];
    const room = [{ handle: 'coord', title: 'C', description: 'd', self: true }];
    const context = { ...base.context, memoryItems: facts, roomMembers: room };
    await h.acts.runAgentStep({ ...base, context });
    expect(h.requests).toHaveLength(3);
    const [first] = h.requests;
    for (const [i, req] of h.requests.entries()) {
      const before = h.requests[i - 1] ?? first;
      expect(req.system).toBe(first?.system);
      expect(req.context).toBe(first?.context);
      expect(req.messages.slice(0, before?.messages.length)).toEqual(before?.messages);
    }
    expect(first?.context).not.toContain('likes tea');
    expect(first?.messages[0]?.text).toContain('likes tea');
  });
});
