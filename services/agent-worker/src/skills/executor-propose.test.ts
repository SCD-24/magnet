import { createHash } from 'node:crypto';
import type pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NATIVE_DEVELOPMENT_SKILL_KEYS } from '@magnet/api-contract/skills';
import type { RunContext } from '@magnet/runtime-contracts';

/**
 * A stand-in for the user-scoped client. It answers the queries the real `@magnet/db` helpers
 * send, applying the `scope_agent_id` rule of runtime.user_skills to the `$2` agent parameter.
 */
interface SkillFixture {
  key: string;
  builtin: boolean;
  name: string;
  description: string;
  instructions: string;
  scopeAgentId: string | null;
}
const db = vi.hoisted(() => ({
  skills: [] as SkillFixture[],
  queries: [] as { sql: string; params: unknown[] }[],
  fileError: undefined as { code: string; message: string } | undefined,
}));

function answer(sql: string, params: unknown[] = []) {
  db.queries.push({ sql, params });
  if (sql.includes('runtime.user_skills')) {
    const agent = params[1] as string | null;
    const rows = db.skills.filter(
      (s) => agent === null || s.scopeAgentId === null || s.scopeAgentId === agent,
    );
    return { rows };
  }
  if (sql.includes('file_skill_proposal')) {
    if (db.fileError !== undefined) throw Object.assign(new Error(), db.fileError);
    return { rows: [{ id: 'p1' }] };
  }
  return { rows: [] };
}

vi.mock('@magnet/db', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  withUserContext: (_pool: unknown, _user: string, fn: (c: unknown) => Promise<unknown>) =>
    fn({ query: async (sql: string, params?: unknown[]) => answer(sql, params) }),
}));

import { environmentBlock } from '../activities/environment-block.js';
import { skillsForAgent } from '@magnet/db';
import {
  executeSkills,
  PROPOSAL_FILED_TEXT,
  runSkillsCall,
  SKILLS_ROLE_SQL,
  UNKNOWN_SKILL,
} from './executor.js';

const pool = {} as pg.Pool;
const AGENT = 'agent-a';
const OTHER = 'agent-b';
const draft = {
  key: 'my-skill',
  name: 'Mine',
  description: 'When to use it.',
  instructions: 'Do the new thing.',
  kind: 'new',
};
const stored: SkillFixture = {
  ...{ key: 'my-skill', builtin: false, name: 'Mine', description: 'Custom' },
  ...{ instructions: 'Step one.', scopeAgentId: null },
};
const scoped: SkillFixture = { ...stored, key: 'b-only', scopeAgentId: OTHER };
const step = { pool, userId: 'u1', agentId: AGENT, taskId: 't1' };
const propose = (input: Record<string, unknown>, extra: object = {}) =>
  runSkillsCall({ ...step, ...extra }, { toolUseId: 'x', action: 'propose', input });
const fileCalls = () => db.queries.filter((q) => q.sql.includes('file_skill_proposal'));

beforeEach(() => {
  db.skills = [stored, scoped];
  db.queries = [];
  db.fileError = undefined;
});

describe('skills propose', () => {
  it('files a new skill under the worker role and tells the agent to carry on, untainted', async () => {
    const { result } = await propose(draft);
    expect(result).toEqual({
      ...{ type: 'tool_result', toolUseId: 'x' },
      ...{ content: PROPOSAL_FILED_TEXT, isError: false },
    });
    expect(PROPOSAL_FILED_TEXT).toBe(
      'Filed for the user to review. Do not wait for an answer; continue the task.',
    );
    expect(db.queries[0]?.sql).toBe(SKILLS_ROLE_SQL);
    expect(fileCalls()[0]?.params).toEqual([
      ...[AGENT, 't1', 'my-skill', 'new', 'Mine', 'When to use it.', 'Do the new thing.'],
      ...[null, false, [...NATIVE_DEVELOPMENT_SKILL_KEYS]],
    ]);
  });

  it('leaves the hidden development keys out of the pending cap only while the flag is off', async () => {
    await propose(draft, { nativeDevelopment: false });
    await propose(draft, { nativeDevelopment: true });
    expect(fileCalls().map((q) => q.params[9])).toEqual([[...NATIVE_DEVELOPMENT_SKILL_KEYS], []]);
  });

  it('marks a proposal filed in a round with taint as from outside content', async () => {
    await propose(draft, { taint: ['web'] });
    expect(fileCalls()[0]?.params[8]).toBe(true);
  });

  it('tells the agent to wait when it has 3 proposals pending', async () => {
    db.fileError = { code: 'P0001', message: 'proposal_cap' };
    const { result } = await propose(draft);
    expect(result).toMatchObject({
      content: 'You already have 3 proposals waiting. Wait for the user to review them.',
      isError: true,
    });
  });

  it('names the 16000 character cap when the database refuses the size', async () => {
    db.fileError = { code: 'P0001', message: 'proposal_too_large' };
    const { result } = await propose(draft);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('16000 characters');
  });

  it('rejects input the propose schema does not accept, before the database', async () => {
    const { result } = await propose({ ...draft, instructions: 'x'.repeat(16001) });
    expect(result.isError).toBe(true);
    expect(result.content).toContain('invalid_arguments');
    expect(db.queries).toEqual([]);
  });

  it('refuses in an unattended run without touching the database', async () => {
    const { result } = await propose(draft, { unattended: true });
    expect(result.isError).toBe(true);
    expect(db.queries).toEqual([]);
  });
});

describe('skills propose of an update', () => {
  it('files the sha256 of the current instructions as the base hash', async () => {
    await propose({ ...draft, kind: 'update' });
    const hash = createHash('sha256').update('Step one.').digest('hex');
    expect(fileCalls()[0]?.params[7]).toBe(hash);
  });

  it('refuses an update of an unknown key', async () => {
    const { result } = await propose({ ...draft, key: 'nope', kind: 'update' });
    expect(result).toMatchObject({ content: 'No such skill to update.', isError: true });
    expect(fileCalls()).toEqual([]);
  });

  it('refuses an update of a skill scoped to another agent as unknown', async () => {
    const { result } = await propose({ ...draft, key: 'b-only', kind: 'update' });
    expect(result).toMatchObject({ content: 'No such skill to update.', isError: true });
  });
});

describe('skill visibility per agent', () => {
  it('gives unknown_skill when reading a skill scoped to another agent', async () => {
    const hidden = await executeSkills({ ...step, action: 'read', input: { name: 'b-only' } });
    expect(hidden).toEqual({ ok: true, result: { error: UNKNOWN_SKILL } });
    const own = await executeSkills({
      ...step,
      agentId: OTHER,
      action: 'read',
      input: { name: 'b-only' },
    });
    expect(own).toEqual({ ok: true, result: { instructions: 'Step one.' } });
  });

  it('lists a scoped skill only in the environment of its own agent', async () => {
    const block = async (agentId: string) => {
      const skills = await skillsForAgent({ query: answer } as never, 'u1', agentId, new Set());
      return environmentBlock({ tools: [], context: { skills } as RunContext });
    };
    expect(await block(AGENT)).not.toContain('b-only');
    expect(await block(OTHER)).toContain('- b-only:');
  });
});
