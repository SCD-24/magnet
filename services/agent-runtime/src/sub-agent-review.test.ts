import { Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import { REVIEWER_NAME, REVIEWER_TOOL_ACTIONS } from '@magnet/runtime-contracts';
import type { PrepareSubAgentInput, PrepareSubAgentResult } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AGENT_MESSAGE_TAG } from './agent-message-frame.js';
import type { MessageProposal } from './agent-message-guard.js';
import { REVIEW_RULES } from './review-header.js';
import { prepareSubAgent } from './sub-agent.js';
import { SPAWN_DISABLED_TEXT } from './sub-agent-checks.js';
import { REVIEW_NOT_WAITING, reviewCall } from './sub-agent-review.js';
import type { Parent, SubAgentDeps } from './sub-agent-types.js';

const mocks = vi.hoisted(() => ({
  skills: vi.fn(),
  room: vi.fn(),
  created: vi.fn(),
  requires: [] as string[],
}));

vi.mock('@magnet/db', async (original) => ({
  ...(await original<object>()),
  withUserContext: (pool: { client: unknown }, _u: string, fn: (c: unknown) => unknown) =>
    Promise.resolve().then(() => fn(pool.client)),
  skillsForAgent: mocks.skills,
}));
/** The real review skill ships; the mock replaces its requirements so each test sets them. */
vi.mock('@magnet/api-contract/skills', async (original) => {
  const real = await original<typeof import('@magnet/api-contract/skills')>();
  const BUILTIN_SKILLS = real.BUILTIN_SKILLS.map((s) =>
    s.key === 'dev-review' ? { ...s, requires: mocks.requires } : s,
  );
  return { ...real, BUILTIN_SKILLS };
});
vi.mock('./room-routing.js', () => ({ loadRoom: mocks.room }));
vi.mock('./agent-wake.js', () => ({ createDelegatedTask: mocks.created }));
vi.mock('./routing-version.js', async (original) => ({
  ...(await original<object>()),
  pinnableVersionOf: () => Promise.resolve(3),
}));

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FB3';
const REVIEW = '01ARZ3NDEKTSV4RRFFQ69G5FB4';
const PLAN = '01ARZ3NDEKTSV4RRFFQ69G5FB7';
const UNKNOWN = 'review: unknown review';
const NEEDS_PLAN = 'review: this agent needs the plan actions show and record_review';
const NOT_IN_ROOMS = 'spawn_subagent is not available in rooms';
const ALLOW = { outcome: Outcome.ALLOW, approvalId: '', reason: '' } as ActionOutcome;
const ASK = { outcome: Outcome.ASK, approvalId: 'ap-1', reason: '' } as ActionOutcome;

/** The review joined with its plan, as SELECT_REVIEW returns it. */
const ROW = {
  ...{ plan_id: PLAN, status: 'requested', commit_sha: 'b'.repeat(40), base_sha: 'a'.repeat(40) },
  ...{ context: 'look at the parser', review_tainted: false, agent_id: AGENT },
  ...{ repo_label: 'repo', repo_key: 'key', goal: 'ship it', plan_tainted: false },
};
const PLAN_TASK = { id: 'n1-build', title: 'Build', done_when: 'tests pass', tainted: false };
/** The agent's tools: more than a reviewer gets, so the cut is visible. */
const TOOLS = [
  { toolId: 'files', version: 1, actions: ['read', 'list', 'grep', 'glob', 'write'] },
  { toolId: 'computer', version: 1, actions: ['exec', 'start_program'] },
  { toolId: 'skills', version: 1, actions: ['read'] },
  { toolId: 'plan', version: 1, actions: ['show', 'record_review', 'review'] },
  { toolId: 'web', version: 1, actions: ['read'] },
];
const without = (toolId: string, action?: string) =>
  TOOLS.flatMap((t) => {
    if (t.toolId !== toolId) return [t];
    return action === undefined ? [] : [{ ...t, actions: t.actions.filter((a) => a !== action) }];
  });
const grantsOf = (tools: typeof TOOLS) => new Map(tools.map((t) => [t.toolId, new Set(t.actions)]));
const LEAD: Parent = {
  task: { hop: 0, correlationId: null, threadId: THREAD, delegationDepth: 0, parentInRoom: false },
  sub: undefined,
};
const INPUT: PrepareSubAgentInput = {
  ...{ userId: USER, taskId: TASK, parentAgentId: AGENT, definitionVersion: '3' },
  ...{ requestId: REVIEW, input: {}, threadId: THREAD, review: { reviewId: REVIEW } },
};

interface Opts {
  review?: Partial<typeof ROW> | null;
  tasks?: (typeof PLAN_TASK)[];
  tools?: typeof TOOLS;
  /** A reviewer row already stored for the request. */
  existing?: boolean;
  spawnDisabled?: boolean;
  outcome?: ActionOutcome;
  /** What plan_review_started throws. */
  startError?: object;
}

/** A lead task, its review rows and everything a prepare of it reaches. */
function world(opts: Opts = {}) {
  const stored: { id: string; child_task_id: string; name: string; brief: string }[] = [];
  const queries: [string, unknown[]][] = [];
  const query = vi.fn((sql: string, params: unknown[] = []) => {
    queries.push([sql, params]);
    let rows: unknown[] = [];
    if (sql.includes('t.delegation_depth')) {
      rows = [{ hop: 0, correlation_id: null, delegation_depth: 0, thread_id: THREAD }];
    } else if (sql.includes('FROM runtime.plan_review r')) {
      rows = opts.review === null ? [] : [{ ...ROW, ...opts.review }];
    } else if (sql.includes('FROM runtime.plan_task')) rows = opts.tasks ?? [PLAN_TASK];
    else if (sql.includes('JOIN runtime.task')) {
      const row = { id: 'sub-0', child_task_id: 'child-0', name: REVIEWER_NAME, brief: 'stored' };
      rows = opts.existing === true ? [{ ...row, review_id: REVIEW }] : stored;
    } else if (sql.includes('count(*)')) rows = [{ n: 0 }];
    else if (sql.includes('plan_review_started') && opts.startError !== undefined) {
      return Promise.reject(Object.assign(new Error('plan_review_state'), opts.startError));
    } else if (sql.includes('INSERT INTO runtime.sub_agent')) {
      const [id, , , , , child, , , name, brief] = params as string[];
      stored.push({ id, child_task_id: child, name, brief, review_id: params[24] } as never);
    }
    return Promise.resolve({ rows, rowCount: rows.length });
  });
  const getAgent = vi.fn(() =>
    Promise.resolve({ tools: opts.tools ?? TOOLS, spawnDisabled: opts.spawnDisabled === true }),
  );
  const proposals: MessageProposal[] = [];
  const proposeAction = (p: MessageProposal) => {
    proposals.push(p);
    return Promise.resolve(opts.outcome ?? ALLOW);
  };
  const deps: SubAgentDeps = {
    ...{ pool: { client: { query } } as unknown as pg.Pool, agents: { getAgent } },
    ...{ guard: { proposeAction }, newId: () => 'sub-1' },
    limits: { maxConcurrent: 20, maxDepth: 2, maxTotal: 50 },
  };
  const ran = (part: string) => queries.filter(([sql]) => sql.includes(part)).map(([, p]) => p);
  /** reviewCall on its own, for a lead whose agent has `skills`. */
  const build = (skills: string[] = [], input = INPUT, parent = LEAD) =>
    reviewCall({ query } as unknown as pg.PoolClient, deps, input, {
      ...{ parent, skills: new Set(skills), grants: grantsOf(opts.tools ?? TOOLS) },
    });
  return { prepare: prepareSubAgent(deps), build, ran, getAgent, proposals };
}

const userText = (res: PrepareSubAgentResult): string =>
  res.status === 'started' ? (res.childInput.userText ?? '') : `not started: ${res.status}`;
const rejected = (error: string) => ({ status: 'rejected', error });

beforeEach(() => {
  mocks.skills.mockReset().mockResolvedValue([]);
  mocks.room.mockReset().mockResolvedValue(undefined);
  mocks.created.mockReset().mockResolvedValue('child-1');
  mocks.requires.length = 0;
});

describe('reviewCall refusals', () => {
  it('refuses a parent that is itself a sub-agent before any read', async () => {
    const w = world();
    const sub = { id: 's', rootTaskId: 'r', depth: 1, ceiling: [], skills: [] };
    expect(await w.build([], INPUT, { ...LEAD, sub })).toBe(
      'review: only the lead can start a review',
    );
    expect(w.ran('plan_review')).toEqual([]);
  });

  it('answers unknown review for no row, another agent plan and a foreign request id', async () => {
    expect(await world({ review: null }).build()).toBe(UNKNOWN);
    expect(await world({ review: { agent_id: 'other' } }).build()).toBe(UNKNOWN);
    const w = world();
    expect(await w.build([], { ...INPUT, requestId: PLAN })).toBe(UNKNOWN);
    expect(w.ran('plan_review')).toEqual([]);
  });

  it('starts a requested review, and a running one only when its reviewer row exists', async () => {
    expect(await world().build()).toMatchObject({ review: { reviewId: REVIEW, planId: PLAN } });
    expect(await world({ review: { status: 'running' } }).build()).toBe(REVIEW_NOT_WAITING);
    const retried = world({ review: { status: 'running' }, existing: true });
    expect(await retried.build()).toMatchObject({ call: { name: REVIEWER_NAME } });
    expect(await world({ review: { status: 'recorded' }, existing: true }).build()).toBe(
      REVIEW_NOT_WAITING,
    );
  });

  it.each(['show', 'record_review'])('refuses a lead without plan %s', async (action) => {
    expect(await world({ tools: without('plan', action) }).build()).toBe(NEEDS_PLAN);
  });
});

describe('reviewCall', () => {
  const built = async (opts: Opts = {}, skills: string[] = []) => {
    const out = await world(opts).build(skills);
    if (typeof out === 'string') throw new Error(out);
    return out;
  };

  it('fixes the name, the header and the complexity, and grants the eight reviewer actions', async () => {
    const { call } = await built();
    expect(call).toMatchObject({ name: REVIEWER_NAME, complexity: 'high' });
    expect(call.brief.startsWith(REVIEW_RULES)).toBe(true);
    expect(call.brief).toContain(`plan id: ${PLAN}`);
    expect(call.brief).toContain('- n1-build | Build | done when: tests pass');
    expect(call.tools).toEqual(REVIEWER_TOOL_ACTIONS);
  });

  it('cuts the tools down to what the lead holds', async () => {
    const tools = without('computer').map((t) =>
      t.toolId === 'files' ? { ...t, actions: ['read', 'grep'] } : t,
    );
    expect((await built({ tools })).call.tools).toEqual([
      { tool_id: 'files', actions: ['read', 'grep'] },
      { tool_id: 'skills', actions: ['read'] },
      { tool_id: 'plan', actions: ['show', 'record_review'] },
    ]);
  });

  it('grants and preloads the review skill when the agent has it, reads skills and fits', async () => {
    mocks.requires.push('files:read', 'plan:record_review');
    const { call } = await built({}, ['dev-review', 'other']);
    expect(call).toMatchObject({ skills: ['dev-review'], preload_skills: true });
  });

  it('starts without the skill when the agent lacks it, cannot read skills or it does not fit', async () => {
    const none = { skills: [], preload_skills: false };
    expect((await built({}, ['other'])).call).toMatchObject(none);
    expect((await built({ tools: without('skills') }, ['dev-review'])).call).toMatchObject(none);
    mocks.requires.push('files:write');
    expect((await built({}, ['dev-review'])).call).toMatchObject(none);
  });

  it('is tainted when the plan, the review or a task is', async () => {
    expect((await built()).review.tainted).toBe(false);
    expect((await built({ review: { plan_tainted: true } })).review.tainted).toBe(true);
    expect((await built({ review: { review_tainted: true } })).review.tainted).toBe(true);
    const tasks = [PLAN_TASK, { ...PLAN_TASK, id: 'n2', tainted: true }];
    expect((await built({ tasks })).review.tainted).toBe(true);
  });
});

describe('prepareSubAgent: a refused review', () => {
  const refusedMarks = (w: ReturnType<typeof world>) => w.ran('plan_review_refused');

  it('marks a rejected review refused once, with the parent task and the review', async () => {
    const w = world({ review: null });
    expect(await w.prepare(INPUT)).toEqual(rejected(UNKNOWN));
    expect(refusedMarks(w)).toEqual([[TASK, REVIEW]]);
  });

  it('marks nothing while the review waits for an approval', async () => {
    const w = world({ outcome: ASK });
    expect(await w.prepare(INPUT)).toEqual({ status: 'awaiting_approval', approvalId: 'ap-1' });
    expect(refusedMarks(w)).toEqual([]);
  });

  it('starts the reviewer of an agent with sub-agents off, marking nothing refused', async () => {
    const w = world({ spawnDisabled: true });
    expect(await w.prepare(INPUT)).toMatchObject({ status: 'started', name: REVIEWER_NAME });
    expect(w.ran('FROM runtime.plan_review r')).toHaveLength(1);
    expect(w.ran('INSERT INTO runtime.sub_agent')[0]?.[24]).toBe(REVIEW);
    expect(refusedMarks(w)).toEqual([]);
  });

  it('answers the switch text for a model-written review key with sub-agents off', async () => {
    const w = world({ spawnDisabled: true });
    const input = { name: 'scout', brief: 'find it', tools: [], skills: [], review: INPUT.review };
    const res = await w.prepare({ ...INPUT, review: undefined, input } as PrepareSubAgentInput);
    expect(res).toEqual(rejected(SPAWN_DISABLED_TEXT));
    expect(w.ran('plan_review')).toEqual([]);
  });

  it('answers the placement text for a parent task in a room', async () => {
    mocks.room.mockResolvedValue({ id: 'room' });
    const w = world();
    expect(await w.prepare(INPUT)).toEqual(rejected(NOT_IN_ROOMS));
    expect(w.getAgent).not.toHaveBeenCalled();
    expect(refusedMarks(w)).toEqual([[TASK, REVIEW]]);
  });

  it('still refuses a review in a room when sub-agents are off', async () => {
    mocks.room.mockResolvedValue({ id: 'room' });
    const w = world({ spawnDisabled: true });
    expect(await w.prepare(INPUT)).toEqual(rejected(NOT_IN_ROOMS));
    expect(refusedMarks(w)).toEqual([[TASK, REVIEW]]);
  });

  it('reads the agent once for a prepare that the review checks refuse', async () => {
    const w = world({ tools: without('plan', 'record_review') });
    expect(await w.prepare(INPUT)).toEqual(rejected(NEEDS_PLAN));
    expect(w.getAgent).toHaveBeenCalledTimes(1);
  });

  it('rejects a review that left the requested state before the start mark', async () => {
    const w = world({ startError: { code: 'P0001' } });
    expect(await w.prepare(INPUT)).toEqual(rejected(REVIEW_NOT_WAITING));
    expect(refusedMarks(w)).toEqual([[TASK, REVIEW]]);
    await expect(world({ startError: { code: '08006' } }).prepare(INPUT)).rejects.toThrow();
  });
});

describe('prepareSubAgent: a started reviewer', () => {
  it('reads the header unframed, on the first prepare and on a retry', async () => {
    const w = world({ review: { plan_tainted: true } });
    const first = await w.prepare(INPUT);
    expect(first).toMatchObject({ status: 'started', name: REVIEWER_NAME, subAgentId: 'sub-1' });
    const again = await w.prepare(INPUT);
    expect(again).toMatchObject({ status: 'started', subAgentId: 'sub-1', childTaskId: 'child-1' });
    for (const res of [first, again]) {
      expect(userText(res).startsWith(REVIEW_RULES)).toBe(true);
      expect(userText(res)).not.toContain(AGENT_MESSAGE_TAG);
    }
    expect(w.ran('plan_review_started')).toEqual([['child-1']]);
    expect(w.ran('INSERT INTO runtime.sub_agent')).toHaveLength(1);
    expect(mocks.created).toHaveBeenCalledTimes(1);
  });

  it('binds the row to the review and its plan, tells the Guard and taints the child', async () => {
    const w = world({ review: { plan_tainted: true } });
    await w.prepare({ ...INPUT, taint: ['mail'] });
    const params = w.ran('INSERT INTO runtime.sub_agent')[0] ?? [];
    const PLAN_ID_PARAM = 21;
    expect(params.slice(PLAN_ID_PARAM, PLAN_ID_PARAM + 4)).toEqual([PLAN, null, false, REVIEW]);
    const sent = new TextDecoder().decode(w.proposals[0]?.arguments);
    expect(sent).toContain(`"review_id":"${REVIEW}"`);
    expect(mocks.created.mock.calls[0]?.[2]).toMatchObject({ taint: ['mail', 'web'] });
  });

  it('treats a model-written review key inside the input as an ordinary spawn', async () => {
    const w = world();
    const input = { name: 'scout', brief: 'find it', tools: [], skills: [], review: INPUT.review };
    const res = await w.prepare({ ...INPUT, review: undefined, input } as PrepareSubAgentInput);
    expect(res).toMatchObject({ status: 'started', name: 'scout' });
    expect(userText(res)).toContain(AGENT_MESSAGE_TAG);
    expect(userText(res).startsWith(REVIEW_RULES)).toBe(false);
    expect(w.ran('plan_review')).toEqual([]);
    expect(w.ran('INSERT INTO runtime.sub_agent')[0]?.[24]).toBeNull();
    expect(new TextDecoder().decode(w.proposals[0]?.arguments)).not.toContain('review_id');
  });
});
