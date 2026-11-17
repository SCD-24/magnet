import type pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ skillInstructions: vi.fn(), query: vi.fn() }));
vi.mock('@magnet/db', () => ({
  skillInstructions: mocks.skillInstructions,
  withUserContext: (_pool: unknown, _user: string, fn: (c: unknown) => Promise<unknown>) =>
    fn({ query: mocks.query }),
}));

import {
  executeSkills,
  isSkillsTool,
  NO_SKILL_TO_UPDATE_TEXT,
  runSkillsCall,
  SKILL_NOT_GRANTED_TEXT,
  SKILLS_ROLE_SQL,
  UNKNOWN_SKILL,
} from './executor.js';

const pool = {} as pg.Pool;
const call = (input: Record<string, unknown>) => ({
  ...{ pool, userId: 'u1', agentId: 'a1', action: 'read', input },
});

describe('executeSkills', () => {
  beforeEach(() => vi.resetAllMocks());

  it('recognises the skills tool ref', () => {
    expect(isSkillsTool('skills@1:read')).toBe(true);
    expect(isSkillsTool('routines@1:list')).toBe(false);
  });

  it('returns the instructions under the worker role, scoped to the calling agent', async () => {
    mocks.skillInstructions.mockResolvedValue('Do the thing.');
    const out = await executeSkills(call({ name: 'web-research' }));
    expect(out).toEqual({ ok: true, result: { instructions: 'Do the thing.' } });
    expect(mocks.query).toHaveBeenCalledWith(SKILLS_ROLE_SQL);
    expect(mocks.skillInstructions).toHaveBeenCalledWith(
      expect.anything(),
      'u1',
      'a1',
      'web-research',
      new Set(),
    );
  });

  it("bounds the read by the step's offered tool actions", async () => {
    mocks.skillInstructions.mockResolvedValue(null);
    const tools = [
      { toolId: 'files', action: 'read' },
      { toolId: 'web', action: 'fetch' },
    ];
    const out = await executeSkills({ ...call({ name: 'report-from-files' }), tools });
    expect(out).toEqual({ ok: true, result: { error: UNKNOWN_SKILL } });
    expect(mocks.skillInstructions).toHaveBeenCalledWith(
      expect.anything(),
      'u1',
      'a1',
      'report-from-files',
      new Set(['files:read', 'web:fetch']),
    );
  });

  it("bounds an update proposal's base read by the offered tool actions", async () => {
    mocks.skillInstructions.mockResolvedValue(null);
    const input = { key: 'b', kind: 'update', name: 'B', description: 'd', instructions: 'i' };
    const tools = [{ toolId: 'files', action: 'grep' }];
    const out = await executeSkills({ ...call(input), action: 'propose', taskId: 't1', tools });
    expect(out).toEqual({ ok: false, text: NO_SKILL_TO_UPDATE_TEXT });
    expect(mocks.skillInstructions).toHaveBeenCalledWith(
      expect.anything(),
      'u1',
      'a1',
      'b',
      new Set(['files:grep']),
    );
  });

  it('returns unknown_skill when the key is unknown or opted out (null)', async () => {
    mocks.skillInstructions.mockResolvedValue(null);
    const out = await executeSkills(call({ name: 'nope' }));
    expect(out).toEqual({ ok: true, result: { error: UNKNOWN_SKILL } });
  });

  it('returns unknown_skill without a read when the name is not a string', async () => {
    const out = await executeSkills(call({ name: 7 }));
    expect(out).toEqual({ ok: true, result: { error: UNKNOWN_SKILL } });
    expect(mocks.skillInstructions).not.toHaveBeenCalled();
  });

  it('rejects an unknown action', async () => {
    const out = await executeSkills({ ...call({ name: 'x' }), action: 'write' });
    expect(out).toEqual({ ok: false, text: 'invalid: unknown skills action' });
  });

  it('hides a database failure behind a tool error and logs it', async () => {
    mocks.skillInstructions.mockRejectedValue(new Error('boom'));
    const warn = vi.fn();
    const out = await executeSkills({ ...call({ name: 'x' }), logger: { warn } });
    expect(out).toEqual({ ok: false, text: expect.stringContaining('skills_failed') });
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe('executeSkills on a sub-agent turn', () => {
  beforeEach(() => vi.resetAllMocks());
  const granted = (input: Record<string, unknown>, grantedSkills: string[]) => ({
    ...call(input),
    grantedSkills,
  });

  it('refuses a skill the sub-agent was not granted, without loading it', async () => {
    mocks.skillInstructions.mockResolvedValue('Secret steps.');
    const out = await executeSkills(granted({ name: 'b' }, ['a']));
    expect(out).toEqual({ ok: false, text: SKILL_NOT_GRANTED_TEXT });
    expect(mocks.skillInstructions).not.toHaveBeenCalled();
    expect(await executeSkills(granted({ name: 'a' }, []))).toEqual(out);
    expect(mocks.skillInstructions).not.toHaveBeenCalled();
  });

  it('loads a granted skill', async () => {
    mocks.skillInstructions.mockResolvedValue('Do the thing.');
    const out = await executeSkills(granted({ name: 'a' }, ['a']));
    expect(out).toEqual({ ok: true, result: { instructions: 'Do the thing.' } });
    expect(mocks.skillInstructions).toHaveBeenCalledWith(
      expect.anything(),
      'u1',
      'a1',
      'a',
      new Set(),
    );
  });

  it('refuses a proposal for a key outside the grant before anything is filed', async () => {
    const input = { key: 'b', kind: 'update', name: 'B', description: 'd', instructions: 'i' };
    const out = await executeSkills({ ...granted(input, ['a']), action: 'propose', taskId: 't1' });
    expect(out).toEqual({ ok: false, text: SKILL_NOT_GRANTED_TEXT });
    expect(mocks.skillInstructions).not.toHaveBeenCalled();
  });
});

describe('runSkillsCall', () => {
  beforeEach(() => vi.resetAllMocks());
  const step = { pool, userId: 'u1', agentId: 'a1' };
  const use = { toolUseId: 't1', action: 'read', input: { name: 'web-research' } };

  it('answers an ungranted skill on a sub-agent turn with an error result, not the skill', async () => {
    mocks.skillInstructions.mockResolvedValue('Secret steps.');
    const { result } = await runSkillsCall({ ...step, grantedSkills: ['a'] }, use);
    expect(result).toEqual({
      ...{ type: 'tool_result', toolUseId: 't1' },
      ...{ content: SKILL_NOT_GRANTED_TEXT, isError: true },
    });
    expect(mocks.skillInstructions).not.toHaveBeenCalled();
  });

  it('returns the instructions as written, not wrapped as untrusted output or tainted', async () => {
    mocks.skillInstructions.mockResolvedValue('Use <b>care</b>.');
    const { result } = await runSkillsCall(step, use);
    expect(result).toEqual({
      type: 'tool_result',
      toolUseId: 't1',
      content: 'Use <b>care</b>.',
      isError: false,
    });
  });

  it('returns an error result for an unknown skill and for a failed read', async () => {
    mocks.skillInstructions.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('x'));
    const unknown = await runSkillsCall(step, use);
    expect(unknown.result).toMatchObject({ content: UNKNOWN_SKILL, isError: true });
    const failed = await runSkillsCall(step, use);
    expect(failed.result).toMatchObject({ isError: true });
    expect(failed.result.content).toContain('skills_failed');
  });
});
