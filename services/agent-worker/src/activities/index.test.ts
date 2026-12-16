import { describe, expect, it } from 'vitest';
import type pg from 'pg';
import { MessageRole, TaskClass } from '@magnet/guard-proto';
import { buildGenerateRequest, createActivities, MAX_TOKENS } from './index.js';
import { taskMessages } from './prompt-parts.js';
import { input } from './step-input-fixture.js';

describe('buildGenerateRequest', () => {
  it('maps turns, system and task class', () => {
    const req = buildGenerateRequest(input);
    expect(req.messages.map((m) => m.role)).toEqual([
      MessageRole.USER,
      MessageRole.ASSISTANT,
      MessageRole.USER,
    ]);
    expect(req.system).toMatch(/^<your_environment>\nYou have no tools\./);
    expect(req.system).not.toContain('be nice');
    expect(req.context).toBe('be nice');
    expect(req.context).not.toContain('Known facts');
    expect(req.messages[2]?.text).toMatch(/Known facts:\n- likes tea\n<\/task_context>\n\nhi$/);
    expect(req.provider).toBe('');
    expect(req.model).toBe('');
    expect(req.taskClass).toBe(TaskClass.COORDINATOR);
    expect(req.maxTokens).toBe(MAX_TOKENS);
    expect(req.maxTokens).toBe(0);
  });

  it('uses plain instructions and triage class', () => {
    const req = buildGenerateRequest({
      ...input,
      modelClass: 'triage',
      context: { turns: [], memoryItems: [] },
    });
    expect(req.system).toMatch(/^<your_environment>\n[^]*<\/your_environment>$/);
    expect(req.context).toBe('be nice');
    expect(req.taskClass).toBe(TaskClass.TRIAGE);
  });

  it('keeps the context the same for one agent across tasks with other facts, rooms and members', () => {
    const other = {
      ...input,
      taskId: '01ARZ3NDEKTSV4RRFFQ69G5FB1',
      context: {
        ...input.context,
        memoryItems: [{ kind: 'fact' as const, content: 'likes coffee', scope: 'user' as const }],
        roomMembers: [{ handle: 'w', title: 'W', description: 'd', self: true }],
        rooms: [{ id: 'R1', title: 'Launch' }],
      },
    };
    const a = buildGenerateRequest(input);
    const b = buildGenerateRequest(other);
    expect(b.context).toBe(a.context);
    expect(b.messages[2]?.text).toContain('likes coffee');
    expect(b.messages[2]?.text).toContain('<room_members>');
  });

  it('lists the routines read at step start in the task context', () => {
    const routinesTool = {
      ...{ modelName: 'routines_list', toolRef: 'routines@1:list', toolId: 'routines' },
      ...{ version: 1, action: 'list', description: '', inputSchema: {}, destination: '' },
      credentialHandle: '',
    };
    const at = '2026-01-01T00:00:00Z';
    const routine = {
      ...{ id: 'r1', agent_id: 'a1', name: 'Digest', kind: 'schedule' as const, cron: '0 9 * * *' },
      ...{ timezone: 'UTC', event_filter: null, prompt: 'Sum up', enabled: true, version: 1 },
      ...{ created_at: at, updated_at: at, next_fire_at: null },
      ...{ delivery: 'chat' as const, delivery_room_id: null },
    };
    const withTool = { ...input, tools: [routinesTool] };
    const messages = taskMessages(withTool, { ok: true, routines: [routine] });
    const req = buildGenerateRequest(withTool, messages);
    expect(req.messages[2]?.text).toContain('- Digest — 0 9 * * * (UTC) — enabled — next run none');
    expect(req.context).not.toContain('Digest');
    const failed = buildGenerateRequest(withTool).messages[2]?.text;
    expect(failed).toContain('Your routines could not be loaded.');
  });

  it('passes the selected model through', () => {
    const req = buildGenerateRequest({ ...input, model: { provider: 'openai', id: 'gpt-x' } });
    expect(req.provider).toBe('openai');
    expect(req.model).toBe('gpt-x');
  });
});

describe('runAgentStep', () => {
  it('propagates model failure and writes nothing', async () => {
    const client = { query: () => Promise.resolve({ rows: [] }), release: () => undefined };
    const pool = { connect: () => Promise.resolve(client) } as unknown as pg.Pool;
    const boom = new Error('model down');
    const acts = createActivities({
      model: { generate: () => Promise.reject(boom) },
      pool,
    });
    await expect(acts.runAgentStep(input)).rejects.toBe(boom);
  });
});
