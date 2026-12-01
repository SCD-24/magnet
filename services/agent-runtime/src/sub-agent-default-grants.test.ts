import { Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import {
  DESKTOP_INPUT_ACTIONS,
  MAX_SUB_AGENT_LIST_ITEMS,
  NEVER_GRANTABLE_TO_SUB_AGENTS,
  neverGrantableToSubAgents,
  spawnToolInputSchema,
} from '@magnet/runtime-contracts';
import type { PrepareSubAgentInput } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MessageProposal } from './agent-message-guard.js';
import { guardArguments, prepareSubAgent } from './sub-agent.js';
import type { ToolRef } from './tool-describe.js';

const mocks = vi.hoisted(() => ({ skills: vi.fn(), created: vi.fn(), room: vi.fn() }));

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
  loadRoom: mocks.room,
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
const ALLOW = { outcome: Outcome.ALLOW, approvalId: '', reason: '' } as ActionOutcome;

const ref = (toolId: string, ...actions: string[]): ToolRef => ({ toolId, version: 1, actions });
/** The parent of the plan: files, computer with desktop input and root, skills, web_fetch. */
const PARENT_TOOLS = [
  ref('files', 'read', 'write'),
  ref('computer', 'exec', 'click', 'exec_root'),
  ref('skills', 'read', 'propose'),
  ref('web_fetch', 'fetch'),
];
const SKILL = { key: 'report-style' };
const BUILTIN = { key: 'web-research' };

type Ceiling = { tool_id: string; actions: string[] }[];
const input = (extra: object = {}) => ({ name: 'scout', brief: 'find the report', ...extra });
const request = (body: unknown): PrepareSubAgentInput => ({
  ...{ userId: USER, taskId: TASK, parentAgentId: AGENT, definitionVersion: '3' },
  ...{ requestId: REQUEST, input: body, threadId: THREAD },
});

/** The pairs `held` grants a sub-agent by default, from the two lists and not from the resolver. */
const grantablePairs = (held: ToolRef[]): string[] =>
  held
    .flatMap((t) => t.actions.map((a) => `${t.toolId}.${a}`))
    .filter((p) => {
      const [toolId = '', action = ''] = p.split('.');
      const desktop = toolId === 'computer' && DESKTOP_INPUT_ACTIONS.includes(action);
      return !neverGrantableToSubAgents(toolId, action) && !desktop;
    })
    .sort();
const pairsOf = (tools: Ceiling): string[] =>
  tools.flatMap((t) => t.actions.map((a) => `${t.tool_id}.${a}`)).sort();

/** The parent task, and when `ceiling` is set the sub-agent row it runs under. */
function rowsFor(sql: string, params: unknown[], inserts: unknown[][], sub?: object): unknown[] {
  const row = inserts[0];
  if (sql.includes('t.delegation_depth')) {
    return [{ hop: 0, correlation_id: null, delegation_depth: 0, thread_id: THREAD }];
  }
  if (sql.includes('parent_task_id::text AS parent')) return [{ parent: null }];
  if (sql.includes('FROM runtime.sub_agent WHERE child_task_id') && params[0] === TASK) {
    return sub === undefined ? [] : [sub];
  }
  if (sql.includes('count(*)')) return [{ n: inserts.length }];
  if (row !== undefined && sql.includes('s.child_task_id, s.name, s.brief')) {
    return [{ id: row[0], child_task_id: row[5], name: row[8], brief: row[9] }];
  }
  return [];
}

function world(tools: ToolRef[] = PARENT_TOOLS, sub?: object) {
  const inserts: unknown[][] = [];
  const proposals: MessageProposal[] = [];
  const query = vi.fn((sql: string, params: unknown[] = []) => {
    if (sql.includes('INSERT INTO runtime.sub_agent')) inserts.push(params);
    const rows = rowsFor(sql, params, inserts, sub);
    return Promise.resolve({ rows, rowCount: rows.length });
  });
  const pool = {
    connect: () => Promise.resolve({ query, release: vi.fn() }),
  } as unknown as pg.Pool;
  const agents = { getAgent: () => Promise.resolve({ instructions: 'i', modelClass: 't', tools }) };
  const proposeAction = vi.fn((p: MessageProposal) => {
    proposals.push(p);
    return Promise.resolve(ALLOW);
  });
  const prepare = prepareSubAgent({
    ...{ pool, agents, guard: { proposeAction } },
    newId: () => SUB_AGENT,
  });
  const asked = (): { tools: Ceiling; skills: string[] } =>
    JSON.parse(new TextDecoder().decode(proposals[0]?.arguments)) as never;
  const stored = () => ({
    ceiling: JSON.parse(String(inserts[0]?.[10])) as Ceiling,
    skills: JSON.parse(String(inserts[0]?.[11])) as string[],
  });
  return { prepare, proposals, inserts, asked, stored };
}

beforeEach(() => {
  mocks.skills.mockReset().mockResolvedValue([SKILL, BUILTIN]);
  mocks.created.mockReset().mockResolvedValue(CHILD);
  mocks.room.mockReset().mockResolvedValue(undefined);
});

describe('omitted tools', () => {
  it("resolve to exactly the parent's grantable set", async () => {
    const w = world();
    await w.prepare(request(input()));
    const expected = grantablePairs(PARENT_TOOLS);
    expect(expected).toEqual([
      'computer.exec',
      'files.read',
      'files.write',
      'skills.read',
      'web_fetch.fetch',
    ]);
    expect(pairsOf(w.asked().tools)).toEqual(expected);
    expect(pairsOf(w.stored().ceiling)).toEqual(expected);
  });

  it('never hold a never-grantable pair, whatever the parent holds', async () => {
    const held = NEVER_GRANTABLE_TO_SUB_AGENTS.filter((e) => !e.includes('@')).map((e) => {
      const [toolId = '', action = ''] = e.split(':');
      return ref(toolId, action === '*' ? 'anything' : action, 'ok');
    });
    const w = world(held);
    await w.prepare(request(input()));
    const given = pairsOf(w.asked().tools);
    expect(given.length).toBeGreaterThan(0);
    for (const p of given) {
      const [toolId = '', action = ''] = p.split('.');
      expect(neverGrantableToSubAgents(toolId, action)).toBe(false);
    }
  });

  it('leave out ask_user even when the parent holds it (#958)', async () => {
    const w = world([ref('ask_user', 'ask'), ref('files', 'read')]);
    await w.prepare(request(input()));
    expect(pairsOf(w.asked().tools)).toEqual(['files.read']);
    expect(pairsOf(w.stored().ceiling)).toEqual(['files.read']);
  });

  it('leave out the magnet built-in tool and a tool with no grantable action', async () => {
    const w = world([
      ref('magnet', 'spawn_subagent'),
      ref('secrets', 'read'),
      ref('files', 'read'),
    ]);
    await w.prepare(request(input()));
    expect(w.asked().tools).toEqual([{ actions: ['read'], tool_id: 'files' }]);
  });

  it('leave out work_item, as deleting a sub-agent purges the items it owns', async () => {
    const w = world([ref('work_item', 'create', 'show', 'list'), ref('files', 'read')]);
    await w.prepare(request(input()));
    expect(w.asked().tools).toEqual([{ actions: ['read'], tool_id: 'files' }]);
    expect(w.stored().ceiling).toEqual([{ actions: ['read'], tool_id: 'files' }]);
  });

  it('pass an explicit work_item request on to the Guard, which refuses it', async () => {
    const w = world([ref('work_item', 'create', 'show'), ref('files', 'read')]);
    const tools = [{ tool_id: 'work_item', actions: ['show'] }];
    await w.prepare(request(input({ tools })));
    expect(w.asked().tools).toEqual(tools);
  });

  it("stay inside a sub-agent parent's own ceiling", async () => {
    const ceiling = [
      { tool_id: 'files', actions: ['read'] },
      { tool_id: 'mail', actions: ['send'] },
    ];
    const sub = { id: 'p', root_task_id: TASK, depth: 1, tools_ceiling: ceiling, skills: [] };
    const w = world(PARENT_TOOLS, sub);
    await w.prepare(request(input()));
    expect(pairsOf(w.asked().tools)).toEqual(['files.read']);
  });
});

describe('omitted tools over the schema limits', () => {
  const pad = (n: number) => String(n).padStart(3, '0');

  it('are capped at the tool limit, the first tool ids kept, and still parse', async () => {
    const many = Array.from({ length: 120 }, (_, i) => ref(`tool_${pad(i)}`, 'run'));
    const first = world([...many].reverse());
    await first.prepare(request(input()));
    const second = world(many);
    await second.prepare(request(input()));
    const given = first.asked().tools;
    expect(given.map((t) => t.tool_id)).toEqual(
      many.slice(0, MAX_SUB_AGENT_LIST_ITEMS).map((t) => t.toolId),
    );
    expect(second.asked().tools).toEqual(given);
    const resolved = { ...input(), tools: given, skills: first.asked().skills };
    expect(spawnToolInputSchema.safeParse(resolved).success).toBe(true);
  });

  it('cap the actions of one tool at the limit, the first sorted kept', async () => {
    const actions = Array.from({ length: 120 }, (_, i) => `act_${pad(i)}`);
    const w = world([ref('bulk', ...actions)]);
    await w.prepare(request(input()));
    const given = w.asked().tools;
    expect(given).toEqual([
      { tool_id: 'bulk', actions: actions.slice(0, MAX_SUB_AGENT_LIST_ITEMS) },
    ]);
    expect(spawnToolInputSchema.safeParse({ ...input(), tools: given }).success).toBe(true);
  });
});

describe('omitted tools in a room', () => {
  const held = [ref('files', 'read'), ref('rooms', 'read', 'post')];
  const rooms = (w: ReturnType<typeof world>) =>
    w.asked().tools.filter((t) => t.tool_id === 'rooms');

  it('leave out the whole rooms tool when the parent thread is a room', async () => {
    mocks.room.mockResolvedValue({ id: THREAD });
    const w = world(held);
    await w.prepare(request(input()));
    expect(rooms(w)).toEqual([]);
    expect(pairsOf(w.asked().tools)).toEqual(['files.read']);
    expect(pairsOf(w.stored().ceiling)).toEqual(['files.read']);
  });

  it('keep rooms read outside a room', async () => {
    const w = world(held);
    await w.prepare(request(input()));
    expect(rooms(w).map((t) => t.actions)).toContainEqual(expect.arrayContaining(['read']));
  });

  it('leave an explicit rooms entry as written, for the Guard to refuse', async () => {
    mocks.room.mockResolvedValue({ id: THREAD });
    const w = world(held);
    const tools = [{ tool_id: 'rooms', actions: ['read'] }];
    await w.prepare(request(input({ tools })));
    expect(rooms(w)).toEqual(tools);
  });
});

describe('explicit tools', () => {
  it('are kept exactly as written', async () => {
    const w = world();
    await w.prepare(
      request(input({ tools: [{ tool_id: 'files', actions: ['read'] }], skills: [] })),
    );
    expect(w.asked().tools).toEqual([{ actions: ['read'], tool_id: 'files' }]);
  });

  it("are still refused outside the parent's tools, asking nothing", async () => {
    const w = world();
    const res = await w.prepare(
      request(input({ tools: [{ tool_id: 'mail', actions: ['send'] }] })),
    );
    expect(res).toEqual({
      status: 'rejected',
      error: 'you cannot grant mail.send: it is not one of your own current tools',
    });
    expect(w.proposals).toEqual([]);
  });

  it('may still name a desktop input action the parent holds', async () => {
    const w = world();
    await w.prepare(
      request(input({ tools: [{ tool_id: 'computer', actions: ['click'] }], skills: [] })),
    );
    expect(pairsOf(w.asked().tools)).toEqual(['computer.click']);
  });
});

describe('omitted skills', () => {
  it("resolve to the parent's skills minus a built-in the tools do not support", async () => {
    const w = world();
    await w.prepare(request(input()));
    expect(w.asked().skills).toEqual([SKILL.key]);
    const supported = world([...PARENT_TOOLS, ref('web_search', 'search')]);
    await supported.prepare(request(input()));
    expect(supported.asked().skills).toEqual([SKILL.key, BUILTIN.key]);
  });

  it('resolve to none, with no refusal, for a parent that cannot read skills', async () => {
    const w = world([ref('files', 'read')]);
    const res = await w.prepare(request(input()));
    expect(res).toMatchObject({ status: 'started' });
    expect(w.asked().skills).toEqual([]);
  });

  it('are bounded by the skills of a sub-agent parent', async () => {
    const sub = {
      id: 'p',
      root_task_id: TASK,
      depth: 1,
      tools_ceiling: [{ tool_id: 'skills', actions: ['read'] }],
      skills: [],
    };
    const w = world(PARENT_TOOLS, sub);
    await w.prepare(request(input()));
    expect(w.asked().skills).toEqual([]);
  });
});

describe('what the Guard and the row see', () => {
  it('is the resolved call: explicit tools and skills, one list for both', async () => {
    const w = world();
    await w.prepare(request(input()));
    const { ceiling, skills } = w.stored();
    const resolved = { ...input(), tools: ceiling, skills };
    expect(new TextDecoder().decode(w.proposals[0]?.arguments)).toBe(
      new TextDecoder().decode(guardArguments(resolved)),
    );
    expect(ceiling).toEqual(
      w.asked().tools.map((t) => ({ tool_id: t.tool_id, actions: t.actions })),
    );
    expect(skills).toEqual([SKILL.key]);
  });
});
