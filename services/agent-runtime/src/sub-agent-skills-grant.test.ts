import { createHash } from 'node:crypto';
import { Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import type { PrepareSubAgentInput } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createRuntimeActivities } from './activities.js';
import type { MessageProposal } from './agent-message-guard.js';
import { prepareSubAgent } from './sub-agent.js';
import type { ToolRef } from './tool-describe.js';

const mocks = vi.hoisted(() => ({ skills: vi.fn(), created: vi.fn() }));

vi.mock('@magnet/db', async (original) => ({
  ...(await original<object>()),
  skillsForAgent: mocks.skills,
}));
/** A stand-in for a built-in that needs a tool action, so the test does not depend on the shipped ones. */
vi.mock('@magnet/api-contract/skills', async (original) => {
  const real = await original<typeof import('@magnet/api-contract/skills')>();
  const standIn = (s: (typeof real.BUILTIN_SKILLS)[number]) =>
    s.key === 'web-research' ? { ...s, requires: ['web_search:search'] } : s;
  return { ...real, BUILTIN_SKILLS: real.BUILTIN_SKILLS.map(standIn) };
});
vi.mock('./room-routing.js', async (original) => ({
  ...(await original<object>()),
  loadRoom: () => Promise.resolve(undefined),
}));
vi.mock('./agent-wake.js', async (original) => ({
  ...(await original<object>()),
  createDelegatedTask: mocks.created,
}));
vi.mock('./routing-version.js', async (original) => ({
  ...(await original<object>()),
  pinnableVersionOf: () => Promise.resolve(3),
}));

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FB3';
const REQUEST = '01ARZ3NDEKTSV4RRFFQ69G5FB4';
const CHILD = '01ARZ3NDEKTSV4RRFFQ69G5FB5';
const SUB_AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FB6';

/** The first-party skills tool as an agent holds it, and its read as a ceiling stores it. */
const SKILLS_REF: ToolRef = { toolId: 'skills', version: 1, actions: ['read'] };
const SKILLS_READ = { tool_id: 'skills', actions: ['read'] };
const SEARCH_REF: ToolRef = { toolId: 'web_search', version: 1, actions: ['search'] };
const SEARCH = { tool_id: 'web_search', actions: ['search'] };
const SKILL = { key: 'report-style', name: 'Report style', description: 'How reports are written' };
const OTHER_SKILL = { key: 'house-voice', name: 'House voice', description: 'Tone of replies' };
const BUILTIN = { key: 'web-research', name: 'web-research', description: 'Research the web' };
const NOT_READABLE =
  'you cannot grant skills: reading skills is not one of your own current tools; pass an empty skills list';

const ALLOW = { outcome: Outcome.ALLOW, approvalId: '', reason: '' } as ActionOutcome;
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

const spawn = (tools: unknown[], skills: string[]) => ({
  name: 'scout',
  brief: 'find the report',
  tools,
  skills,
});
const request = (input: unknown): PrepareSubAgentInput => ({
  ...{ userId: USER, taskId: TASK, parentAgentId: AGENT, definitionVersion: '3' },
  ...{ requestId: REQUEST, input, threadId: THREAD },
});

/** The rows of one query: the parent task, then the sub-agent row exactly as the insert wrote it. */
function rowsFor(inserts: unknown[][], sql: string, params: unknown[]): unknown[] {
  const row = inserts[0];
  if (sql.includes('t.delegation_depth')) {
    return [{ hop: 0, correlation_id: null, delegation_depth: 0, thread_id: THREAD }];
  }
  if (sql.includes('parent_task_id::text AS parent')) return [{ parent: null }];
  if (sql.includes('count(*)')) return [{ n: inserts.length }];
  if (row === undefined) return [];
  if (sql.includes('s.child_task_id, s.name, s.brief')) {
    return [{ id: row[0], child_task_id: row[5], name: row[8], brief: row[9] }];
  }
  if (sql.includes('FROM runtime.sub_agent WHERE child_task_id') && params[0] === CHILD) {
    const [ceiling, skills] = [
      JSON.parse(String(row[10])),
      JSON.parse(String(row[11])),
    ] as unknown[];
    return [{ id: row[0], root_task_id: TASK, depth: row[7], tools_ceiling: ceiling, skills }];
  }
  return [];
}

/** A parent agent holding `tools`, with the pool, Guard and catalog its spawn and its child read. */
function world(tools: ToolRef[] = [SEARCH_REF, SKILLS_REF]) {
  const inserts: unknown[][] = [];
  const proposals: MessageProposal[] = [];
  const query = vi.fn((sql: string, params: unknown[] = []) => {
    if (sql.includes('INSERT INTO runtime.sub_agent')) inserts.push(params);
    const rows = rowsFor(inserts, sql, params);
    return Promise.resolve({ rows, rowCount: rows.length });
  });
  const pool = {
    connect: () => Promise.resolve({ query, release: vi.fn() }),
  } as unknown as pg.Pool;
  const agents = {
    getAgent: () => Promise.resolve({ instructions: 'i', modelClass: 'triage', tools }),
  };
  const proposeAction = vi.fn((p: MessageProposal) => {
    proposals.push(p);
    return Promise.resolve(ALLOW);
  });
  const guard = { proposeAction };
  const prepare = prepareSubAgent({ pool, agents, guard, newId: () => SUB_AGENT });
  /** The Guard arguments of proposal `n`, as the text the Guard reads. */
  const asked = (n = 0): string => new TextDecoder().decode(proposals[n]?.arguments);
  /** The ceiling and skills columns of the inserted row, as the text the insert wrote. */
  const stored = () => ({ ceiling: String(inserts[0]?.[10]), skills: String(inserts[0]?.[11]) });
  return { pool, agents, prepare, proposals, inserts, asked, stored };
}

type AskedArgs = { tools: unknown; skills: unknown };
const parsed = (text: string): AskedArgs => JSON.parse(text) as AskedArgs;

beforeEach(() => {
  mocks.skills.mockReset().mockResolvedValue([SKILL, OTHER_SKILL]);
  mocks.created.mockReset().mockResolvedValue(CHILD);
});

describe('prepareSubAgent: granted skills imply the skills read', () => {
  it('asks the Guard about, and stores, the skills read when skills are granted without it', async () => {
    const w = world();
    const res = await w.prepare(request(spawn([SEARCH], [SKILL.key])));
    expect(res).toMatchObject({ status: 'started', subAgentId: SUB_AGENT });
    expect(parsed(w.asked()).tools).toEqual([
      { actions: ['read'], tool_id: 'skills' },
      { actions: ['search'], tool_id: 'web_search' },
    ]);
    expect(JSON.parse(w.stored().ceiling)).toEqual(parsed(w.asked()).tools);
    expect(JSON.parse(w.stored().skills)).toEqual(parsed(w.asked()).skills);
    expect(w.stored().skills).toBe('["report-style"]');
  });

  it('does not repeat a skills read the call already names', async () => {
    const w = world();
    await w.prepare(request(spawn([SKILLS_READ, SEARCH], [SKILL.key])));
    expect(w.stored().ceiling).toBe(JSON.stringify([SKILLS_READ, SEARCH]));
    expect(parsed(w.asked()).tools).toEqual(JSON.parse(w.stored().ceiling));
  });

  it('adds the read to a skills entry that names only other actions, keeping them', async () => {
    const w = world([SEARCH_REF, { ...SKILLS_REF, actions: ['read', 'propose'] }]);
    await w.prepare(request(spawn([{ tool_id: 'skills', actions: ['propose'] }], [SKILL.key])));
    expect(w.stored().ceiling).toBe('[{"tool_id":"skills","actions":["propose","read"]}]');
    expect(parsed(w.asked()).tools).toEqual(JSON.parse(w.stored().ceiling));
  });

  it('leaves a call without skills byte for byte as it was', async () => {
    const w = world();
    await w.prepare(request(spawn([SEARCH], [])));
    expect(w.asked()).toBe(
      `{"brief_sha256":"${sha256('find the report')}","isolation":null,` +
        `"name_sha256":"${sha256('scout')}","skills":[],` +
        '"tools":[{"actions":["search"],"tool_id":"web_search"}]}',
    );
    expect(w.stored()).toEqual({
      ceiling: '[{"tool_id":"web_search","actions":["search"]}]',
      skills: '[]',
    });
  });

  it('refuses skills from a parent that cannot read skills itself, asking and writing nothing', async () => {
    const w = world([SEARCH_REF]);
    expect(await w.prepare(request(spawn([SEARCH], [SKILL.key])))).toEqual({
      status: 'rejected',
      error: NOT_READABLE,
    });
    expect(NOT_READABLE).not.toContain('\n');
    expect(w.proposals).toEqual([]);
    expect(w.inserts).toEqual([]);
  });

  it('returns the same sub-agent on a retry, asking the Guard the same and storing one ceiling', async () => {
    const w = world();
    const first = await w.prepare(request(spawn([SEARCH], [SKILL.key])));
    expect(await w.prepare(request(spawn([SEARCH], [SKILL.key])))).toEqual(first);
    expect(w.asked(1)).toBe(w.asked(0));
    expect(w.inserts).toHaveLength(1);
  });
});

describe('a sub-agent spawned with skills and no skills tool', () => {
  it('is offered the skills read and has exactly its granted skills listed', async () => {
    const w = world();
    await w.prepare(request(spawn([SEARCH], [SKILL.key])));
    const describeTools = (req: { refs: ToolRef[] }) => {
      const refs = req.refs.flatMap((r) => r.actions.map((action) => ({ ...r, action })));
      const tools = refs.map(({ toolId, version, action }) => ({
        ...{ modelName: `${toolId}_${action}`, toolId, version, action },
        ...{ toolRef: `${toolId}@${String(version)}`, description: action },
        ...{ inputSchemaJson: '{"type":"object"}', destination: '', credentialHandle: '' },
      }));
      return Promise.resolve({ tools });
    };
    const memory = { buildContext: vi.fn().mockResolvedValue({ turns: [], memoryItems: [] }) };
    const acts = createRuntimeActivities({
      ...{ pool: w.pool, memory, agents: w.agents, tools: { describeTools } },
    });
    const out = await acts.buildContext({
      ...{ userId: USER, agentId: AGENT, threadId: REQUEST, taskId: CHILD },
    });
    expect(out.tools.map((t) => `${t.toolRef}:${t.action}`)).toContain('skills@1:read');
    expect(out.context.skills).toEqual([SKILL]);
    expect(out.context.subAgent?.tools).toEqual(JSON.parse(w.stored().ceiling));
  });
});

describe('prepareSubAgent: a built-in skill needs its tool actions granted', () => {
  it("refuses a built-in whose requirements are outside the child's tools, asking and writing nothing", async () => {
    mocks.skills.mockResolvedValue([SKILL, BUILTIN]);
    const w = world();
    expect(await w.prepare(request(spawn([], [BUILTIN.key])))).toEqual({
      status: 'rejected',
      error:
        'you cannot grant skill web-research: it needs tool actions the sub-agent is not granted: ' +
        'web_search:search',
    });
    expect(w.proposals).toEqual([]);
    expect(w.inserts).toEqual([]);
  });

  it("grants a built-in whose requirements are within the child's tools", async () => {
    mocks.skills.mockResolvedValue([SKILL, BUILTIN]);
    const w = world();
    const res = await w.prepare(request(spawn([SEARCH], [BUILTIN.key, SKILL.key])));
    expect(res).toMatchObject({ status: 'started', subAgentId: SUB_AGENT });
    expect(JSON.parse(w.stored().skills)).toEqual(expect.arrayContaining([BUILTIN.key, SKILL.key]));
  });
});

describe("prepareSubAgent: the parent agent's skills are read within its grants", () => {
  it("passes the requirement keys of the parent agent's tools, reading once per spawn", async () => {
    const w = world();
    await w.prepare(request(spawn([SEARCH], [SKILL.key])));
    expect(mocks.skills).toHaveBeenCalledTimes(1);
    const keys = new Set(['web_search:search', 'skills:read']);
    expect(mocks.skills).toHaveBeenCalledWith(expect.anything(), USER, AGENT, keys);
  });

  it('passes only what its ceiling allows for a parent that is itself a sub-agent', async () => {
    const w = world();
    await w.prepare(request(spawn([SEARCH], [])));
    mocks.skills.mockClear();
    await w.prepare({ ...request(spawn([], [])), taskId: CHILD, requestId: SUB_AGENT });
    expect(mocks.skills).toHaveBeenCalledTimes(1);
    const keys = new Set(['web_search:search']);
    expect(mocks.skills).toHaveBeenCalledWith(expect.anything(), USER, AGENT, keys);
  });
});
