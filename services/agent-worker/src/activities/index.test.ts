import { describe, expect, it } from 'vitest';
import type pg from 'pg';
import { MessageRole, TaskClass } from '@magnet/guard-proto';
import { buildGenerateRequest, createActivities, MAX_TOKENS } from './index.js';
import { input } from './step-input-fixture.js';

describe('buildGenerateRequest', () => {
  it('maps turns, system and task class', () => {
    const req = buildGenerateRequest(input);
    expect(req.messages.map((m) => m.role)).toEqual([
      MessageRole.USER,
      MessageRole.ASSISTANT,
      MessageRole.USER,
    ]);
    expect(req.system).toBe('be nice');
    expect(req.context.split('\n\n')[0]).toBe('Known facts:\n- likes tea');
    expect(req.context.split('\n\n')[1]).toMatch(/^<your_environment>\nYou have no tools\./);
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
    expect(req.system).toBe('be nice');
    expect(req.context).toMatch(/^<your_environment>\n[^]*<\/your_environment>$/);
    expect(req.taskClass).toBe(TaskClass.TRIAGE);
  });

  it('lists the routines read at step start in the environment block', () => {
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
    };
    const withTool = { ...input, tools: [routinesTool] };
    const req = buildGenerateRequest(withTool, undefined, { ok: true, routines: [routine] });
    expect(req.context).toContain('- Digest — 0 9 * * * (UTC) — enabled — next run none');
    expect(buildGenerateRequest(withTool).context).toContain('Your routines could not be loaded.');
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
