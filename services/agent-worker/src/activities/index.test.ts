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
    expect(req.context).toBe('Known facts:\n- likes tea');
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
    expect(req.context).toBe('');
    expect(req.taskClass).toBe(TaskClass.TRIAGE);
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
