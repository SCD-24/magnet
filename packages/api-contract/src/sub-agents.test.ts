import { describe, expect, it } from 'vitest';
import * as main from './index.js';

describe('sub-agent model fields', () => {
  const base = {
    id: '01HV0000000000000000000000',
    name: 'worker',
    status: 'running',
    depth: 1,
    parent_sub_agent_id: null,
    tools: [],
    skills: [],
    isolation: 'none',
    workspace_path: null,
    workspace_changed: null,
    created_at: '2030-01-01T00:00:00Z',
    ended_at: null,
  };

  it('SubAgentView requires the four model fields, each nullable', () => {
    const nulls = { model_provider: null, model_id: null, model_tier: null, model_source: null };
    expect(main.SubAgentView.parse({ ...base, ...nulls })).toMatchObject(nulls);
    expect(main.SubAgentView.safeParse(base).success).toBe(false);
  });

  it('SubAgentView parses a decided sub-agent', () => {
    const decided = {
      ...base,
      model_provider: 'anthropic',
      model_id: 'claude-haiku-5-5',
      model_tier: 'fast',
      model_source: 'decision',
    };
    expect(main.SubAgentView.parse(decided)).toEqual(decided);
  });

  it('SubAgentView rejects a model_tier or model_source outside its set', () => {
    const nulls = { model_provider: null, model_id: null };
    expect(
      main.SubAgentView.safeParse({ ...base, ...nulls, model_tier: 'turbo', model_source: null })
        .success,
    ).toBe(false);
    for (const source of ['decision', 'rule', 'parent']) {
      expect(
        main.SubAgentView.safeParse({
          ...base,
          ...nulls,
          model_tier: null,
          model_source: source,
        }).success,
      ).toBe(true);
    }
    expect(
      main.SubAgentView.safeParse({ ...base, ...nulls, model_tier: null, model_source: 'guess' })
        .success,
    ).toBe(false);
  });
});
