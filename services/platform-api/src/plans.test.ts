import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Client } from '@connectrpc/connect';
import { PlanDetail, PlanList } from '@magnet/api-contract/plan-view';
import { fakePool } from '@magnet/db/testing';
import type { Computer } from '@magnet/guard-proto';
import { ulid } from 'ulid';
import { describe, expect, it, vi } from 'vitest';
import { dispatchPlans, isPlansRoute, needsOf } from './plans.js';
import type { PlansDeps } from './plans.js';

const USER = ulid();
const AGENT = ulid();
const PLAN = ulid();
const THREAD = ulid();
const AT = new Date('2026-01-01T00:00:00Z');

/** A plan as the list query reads it: open, waiting on nothing, one live task. */
const listRow = (extra: Record<string, unknown> = {}) => ({
  id: PLAN,
  agent_id: AGENT,
  repo_label: 'team/app',
  status: 'open',
  question: null,
  approval_required: false,
  approved_at: null,
  updated_at: AT,
  tasks_total: 2,
  tasks_done: 1,
  ack_pending: false,
  thread_ids: [THREAD],
  ...extra,
});

/** The plan row as the detail query reads it. */
const planRow = (extra: Record<string, unknown> = {}) => ({
  ...listRow(),
  repo_key: 'git.example.org/team/app',
  status_reason: null,
  request: 'Fix the parser.',
  goal: '<b>The parser accepts empty input.</b>',
  out_of_scope: '',
  assumptions: '',
  impact: '',
  base_ref: 'main',
  base_sha: null,
  branch: null,
  risk: { deletes_data: true },
  ship_mode: null,
  pr_url: 'https://git.example.org/team/app/pull/7',
  pr_number: 7,
  pushed_sha: null,
  tainted: false,
  version: 'f'.repeat(32),
  created_at: AT,
  ...extra,
});

const task = {
  id: 't1',
  wave: 1,
  title: 'Task t1',
  brief: 'Change the parser.',
  files: ['src/parser.ts'],
  shared_files: [],
  complexity: 'low',
  done_when: 'The parser test passes.',
  status: 'started',
  block_reason: null,
  branch: null,
  verify_failures: 1,
};
const review = {
  id: ulid(),
  commit_sha: 'a'.repeat(40),
  base_sha: 'b'.repeat(40),
  context: '',
  status: 'running',
  verdict: null,
  summary: null,
  created_at: AT,
  recorded_at: null,
};

interface Rows {
  list?: unknown[];
  live?: unknown[];
  plan?: unknown[];
  reviews?: unknown[];
  pendingPlans?: unknown[];
  /** The gate row, the dev setting row, the newest block notice and the list-side gate needs. */
  gate?: unknown[];
  dev?: unknown[];
  notice?: unknown[];
  needs?: unknown[];
}

/** A pool whose queries answer by the table they read. */
function pool(rows: Rows) {
  return fakePool({
    handler: (sql) => {
      if (sql.includes('tasks_total')) return rows.list ?? [];
      if (sql.includes('gate_waiting')) return rows.needs ?? [];
      if (sql.includes('FROM runtime.plan_gate g')) return rows.gate ?? [];
      if (sql.includes('FROM policy.pr_block_notice')) return rows.notice ?? [];
      if (sql.startsWith('SELECT runtime.dev_settings_for')) return rows.dev ?? [];
      if (sql.includes('FROM runtime.plan p WHERE p.id = ANY')) return rows.pendingPlans ?? [];
      if (sql.includes('AS n FROM')) return rows.live ?? [];
      if (sql.includes('runtime.plan_version')) return rows.plan ?? [];
      if (sql.includes('verify_failures')) return [task];
      if (sql.includes('reviewer_running')) return rows.reviews ?? [];
      if (sql.includes('step.model_call')) return [{ rounds: 3, input_tokens: '10' }];
      return undefined;
    },
  });
}

type ListWakes = (...args: unknown[]) => Promise<{ wakes: unknown[] }>;

/** Deps with a computer client whose listWakes answers `listWakes`; none when it is undefined. */
function deps(p: ReturnType<typeof fakePool>, listWakes?: ListWakes) {
  const calls = vi.fn(listWakes ?? (() => Promise.resolve({ wakes: [] })));
  const computer = { listWakes: calls } as unknown as Client<typeof Computer>;
  const d: PlansDeps = { pool: p.pool, ...(listWakes === undefined ? {} : { computer }) };
  return { d, calls };
}

/** Deps with the NATIVE_DEVELOPMENT flag on. */
function flagged(p: ReturnType<typeof fakePool>, on = true): PlansDeps {
  return { pool: p.pool, nativeDevelopment: on };
}

async function call(d: PlansDeps, url: string) {
  const res = { writeHead: vi.fn(), end: vi.fn(), setHeader: vi.fn() };
  const path = new URL(url, 'http://x').pathname;
  const req = { method: 'GET', url } as IncomingMessage;
  await dispatchPlans(d, USER, req, path, res as unknown as ServerResponse);
  return {
    status: res.writeHead.mock.calls[0]?.[0] as number,
    body: JSON.parse(String(res.end.mock.calls[0]?.[0])) as Record<string, unknown>,
  };
}

const LIST_URL = `/v1/agents/${AGENT}/plans`;
const PLAN_URL = `/v1/plans/${PLAN}`;
const noWakes: ListWakes = () => Promise.resolve({ wakes: [] });

describe('Plan view routes', () => {
  it('matches only GET on the two paths', () => {
    expect(isPlansRoute('GET', LIST_URL)).toBe(true);
    expect(isPlansRoute('GET', PLAN_URL)).toBe(true);
    expect(isPlansRoute('POST', PLAN_URL)).toBe(false);
    expect(isPlansRoute('GET', `/v1/agents/${AGENT}`)).toBe(false);
  });

  it('lists in the contract shape and passes ?thread= to the query', async () => {
    const p = pool({ list: [listRow()], live: [{ plan_id: PLAN, n: 1 }] });
    const { status, body } = await call(deps(p).d, `${LIST_URL}?thread=${THREAD}`);
    expect(status).toBe(200);
    expect(PlanList.parse(body).plans[0]).toMatchObject({ id: PLAN, needs: null, stalled: false });
    const list = p.calls.find((c) => c.sql.includes('tasks_total'));
    expect(list?.params).toEqual([AGENT, 50, THREAD]);
  });

  it('answers what the plan needs: answer, approval, checks, gate_ack, pr_blocked, then acknowledgement', () => {
    const base = {
      ...{ status: 'open', approval_required: true, approved_at: null, ack_pending: true },
      ...{ checks_pending: true, gate_waiting: true, pr_held: true },
    };
    expect(needsOf({ ...base, status: 'needs_user' })).toBe('answer');
    expect(needsOf(base)).toBe('approval');
    expect(needsOf({ ...base, approved_at: AT })).toBe('checks');
    expect(needsOf({ ...base, approved_at: AT, status: 'paused' })).toBe('checks');
    expect(needsOf({ ...base, approved_at: AT, status: 'shipped' })).toBe('gate_ack');
    expect(needsOf({ ...base, approved_at: AT, checks_pending: false })).toBe('gate_ack');
    const noGate = { ...base, approved_at: AT, checks_pending: false, gate_waiting: false };
    expect(needsOf(noGate)).toBe('pr_blocked');
    expect(needsOf({ ...noGate, pr_held: false })).toBe('acknowledgement');
    expect(needsOf({ ...base, approval_required: false, ack_pending: false })).toBe('checks');
    expect(needsOf({ ...base, approval_required: false, checks_pending: false })).toBe('gate_ack');
    const quiet = { ...base, approval_required: false, ack_pending: false, checks_pending: false };
    const none = { ...quiet, gate_waiting: false, pr_held: false };
    expect(needsOf({ ...none, gate_waiting: true })).toBe('gate_ack');
    expect(needsOf({ ...none, pr_held: true })).toBe('pr_blocked');
    expect(needsOf(none)).toBeNull();
  });

  it('answers needs checks for every listed plan of a repository with a proposal, in one query', async () => {
    const other = ulid();
    const p = pool({ list: [listRow(), listRow({ id: other })], pendingPlans: [{ id: PLAN }] });
    const { body } = await call(flagged(p), LIST_URL);
    expect(PlanList.parse(body).plans.map((x) => [x.id, x.needs])).toEqual([
      [PLAN, 'checks'],
      [other, null],
    ]);
    const queries = p.calls.filter((c) => c.sql.includes('runtime.repo_check_proposal r'));
    expect(queries).toHaveLength(1);
    expect(queries[0]?.params).toEqual([[PLAN, other]]);
  });

  it.each([false, undefined])(
    'never answers checks, and reads no check table, with the flag %s',
    async (on) => {
      const p = pool({ list: [listRow()], pendingPlans: [{ id: PLAN }], plan: [planRow()] });
      const d = { pool: p.pool, nativeDevelopment: on };
      const list = await call(d, LIST_URL);
      expect(PlanList.parse(list.body).plans[0]?.needs).toBeNull();
      const detail = PlanDetail.parse((await call(d, PLAN_URL)).body);
      expect([detail.needs, detail.check_setup]).toEqual([null, undefined]);
      const reads = /repo_check|repo_setting|runtime\.verify_|plan_gate|dev_settings|pr_block/;
      expect(p.calls.some((c) => reads.test(c.sql))).toBe(false);
      expect(detail.gate).toBeUndefined();
    },
  );

  it.each([
    ['no pending wake', noWakes, true],
    ['a pending wake', () => Promise.resolve({ wakes: [{ id: 'w' }] }), false],
    ['a failing wake lookup', () => Promise.reject(new Error('down')), null],
  ] as [string, ListWakes, boolean | null][])(
    'answers stalled for an idle open plan with %s',
    async (_name, listWakes, stalled) => {
      const { d, calls } = deps(pool({ list: [listRow(), listRow({ id: ulid() })] }), listWakes);
      const { body } = await call(d, LIST_URL);
      expect(PlanList.parse(body).plans.map((x) => x.stalled)).toEqual([stalled, stalled]);
      expect(calls).toHaveBeenCalledTimes(1);
      expect(calls).toHaveBeenCalledWith({ userId: USER, agentId: AGENT }, expect.anything());
    },
  );

  it('answers stalled null without a computer client or without VMs', async () => {
    const p = pool({ list: [listRow()] });
    expect((await call(deps(p).d, LIST_URL)).body).toMatchObject({ plans: [{ stalled: null }] });
    const { d, calls } = deps(p, noWakes);
    const off = await call({ ...d, computerVmsAvailable: false }, LIST_URL);
    expect(off.body).toMatchObject({ plans: [{ stalled: null }] });
    expect(calls).not.toHaveBeenCalled();
  });

  it.each(['paused', 'ready_to_ship'])(
    'answers stalled false for an idle %s plan, with no wake lookup',
    async (status) => {
      const { d, calls } = deps(pool({ list: [listRow({ status })] }), noWakes);
      const { body } = await call(d, LIST_URL);
      expect(PlanList.parse(body).plans.map((x) => [x.needs, x.stalled])).toEqual([[null, false]]);
      expect(calls).not.toHaveBeenCalled();
    },
  );

  it('makes no wake lookup when no plan could be stalled', async () => {
    const rows = [
      listRow({ status: 'needs_user', question: 'Which branch?' }),
      listRow({ id: ulid(), status: 'shipped' }),
      listRow({ id: ulid() }),
    ];
    const live = [{ plan_id: rows[2]?.id, n: 1 }];
    const { d, calls } = deps(pool({ list: rows, live }), noWakes);
    const { body } = await call(d, LIST_URL);
    const plans = PlanList.parse(body).plans;
    expect(plans.map((x) => [x.needs, x.stalled])).toEqual([
      ['answer', false],
      [null, false],
      [null, false],
    ]);
    expect(calls).not.toHaveBeenCalled();
  });

  it('answers the detail in the contract shape, a running review of an ended reviewer failed', async () => {
    const reviews = [
      { ...review, reviewer_running: false },
      { ...review, id: ulid(), reviewer_running: true },
    ];
    const p = pool({ plan: [planRow({ approval_required: true })], reviews });
    const { status, body } = await call(deps(p, noWakes).d, PLAN_URL);
    expect(status).toBe(200);
    const detail = PlanDetail.parse(body);
    expect(detail.reviews.map((r) => r.status)).toEqual(['failed', 'running']);
    expect(detail).toMatchObject({ needs: 'approval', stalled: false });
    expect(detail.pr_url).toBe('https://git.example.org/team/app/pull/7');
    expect(detail.risk).toEqual({
      deletes_data: true,
      changes_public_contract: false,
      changes_stored_format: false,
    });
    expect(detail.usage).toMatchObject({ rounds: 3, input_tokens: 10, output_tokens: 0 });
    expect(detail.tasks[0]?.verify_failures).toBe(1);
    expect(detail.goal).toBe('<b>The parser accepts empty input.</b>');
  });

  it.each(['http://git.example.org/pull/7', 'https://user:pw@git.example.org/pull/7'])(
    'answers a stored pr_url that is not a plain https URL (%s) as null',
    async (stored) => {
      const p = pool({ plan: [planRow({ pr_url: stored })] });
      const { body } = await call(deps(p, noWakes).d, PLAN_URL);
      expect(PlanDetail.parse(body).pr_url).toBeNull();
    },
  );

  it.each([`/v1/agents/not-an-id/plans`, `${LIST_URL}?thread=not-an-id`, `/v1/plans/not-an-id`])(
    'answers 400 invalid_id for %s',
    async (url) => {
      const p = pool({});
      const { status, body } = await call(deps(p).d, url);
      expect([status, body.code]).toEqual([400, 'invalid_id']);
      expect(p.calls).toHaveLength(0);
    },
  );

  it('answers 404 plan_not_found for an unknown or foreign plan', async () => {
    const { status, body } = await call(deps(pool({ plan: [] })).d, PLAN_URL);
    expect([status, body.code]).toEqual([404, 'plan_not_found']);
  });

  it('answers 200 with an empty list for an agent with no plan of the caller', async () => {
    const { status, body } = await call(deps(pool({ list: [] })).d, LIST_URL);
    expect([status, body]).toEqual([200, { plans: [] }]);
  });
});

const gateRow = (state: string) => ({
  ...{ commit_sha: 'a'.repeat(40), state, required: true, remote_base_sha: 'b'.repeat(40) },
  ...{ clauses: [{ id: 'check_files', ok: false, detail: 'package.json' }] },
  ...{ check_files: ['package.json'], computed_at: AT, acked_at: null },
});
const noticeRow = { role: 'open_pr', reason: 'approval_pending', at: AT };

describe('Plan view gate', () => {
  it('shows the gate, the switches and the held pull-request step of a plan ready to ship', async () => {
    const dev = [{ r: { require_gate: { value: true, source: 'agent' } } }];
    const rows = { plan: [planRow({ status: 'ready_to_ship' })], gate: [gateRow('passed')], dev };
    const p = pool({ ...rows, notice: [noticeRow] });
    const detail = PlanDetail.parse((await call(flagged(p), PLAN_URL)).body);
    expect(detail.gate).toEqual({ ...gateRow('passed'), computed_at: AT.toISOString() });
    expect(detail.dev_gate).toEqual({ require_gate: true, force_with_lease: false });
    expect(detail.pr_blocked).toEqual({ ...noticeRow, at: AT.toISOString() });
    expect(detail.needs).toBe('pr_blocked');
  });

  it.each([
    ['open', 'stale'],
    ['paused', 'stale'],
    ['ready_to_ship', 'passed'],
    ['shipped', 'passed'],
  ])('shows a stored pass of a %s plan as %s', async (status, state) => {
    const p = pool({ plan: [planRow({ status })], gate: [gateRow('passed')] });
    expect(PlanDetail.parse((await call(flagged(p), PLAN_URL)).body).gate?.state).toBe(state);
  });

  it('shows no gate, both switches off and no notice for a plan without a gate row', async () => {
    const p = pool({ plan: [planRow()], notice: [noticeRow] });
    const detail = PlanDetail.parse((await call(flagged(p), PLAN_URL)).body);
    expect([detail.gate, detail.pr_blocked]).toEqual([null, null]);
    expect(detail.dev_gate).toEqual({ require_gate: false, force_with_lease: false });
    expect(p.calls.some((c) => c.sql.includes('pr_block_notice'))).toBe(false);
  });

  it.each([
    ['a gate that waits', 'open', 'needs_ack', undefined, 'gate_ack'],
    ['a gate that waits and a notice', 'ready_to_ship', 'needs_ack', noticeRow, 'gate_ack'],
    ['a notice of a plan ready to ship', 'ready_to_ship', 'passed', noticeRow, 'pr_blocked'],
    ['a notice of a plan not ready to ship', 'open', 'passed', noticeRow, null],
    ['a failed gate', 'open', 'failed', undefined, null],
  ])(
    'answers the same need in the list and the detail for %s',
    async (_n, status, state, n, needs) => {
      const waiting = state === 'needs_ack';
      const held = status === 'ready_to_ship' && n !== undefined;
      const list = {
        list: [listRow({ status })],
        needs: [{ id: PLAN, gate_waiting: waiting, pr_held: held }],
      };
      const detail = { plan: [planRow({ status })], gate: [gateRow(state)], notice: n ? [n] : [] };
      const listed = PlanList.parse((await call(flagged(pool(list)), LIST_URL)).body);
      const shown = PlanDetail.parse((await call(flagged(pool(detail)), PLAN_URL)).body);
      expect([listed.plans[0]?.needs, shown.needs]).toEqual([needs, needs]);
    },
  );

  it.each(['shipped', 'abandoned'])(
    'shows no gate_ack need on the detail of a %s plan whose gate waits',
    async (status) => {
      const p = pool({ plan: [planRow({ status })], gate: [gateRow('needs_ack')] });
      const shown = PlanDetail.parse((await call(flagged(p), PLAN_URL)).body);
      expect([shown.gate?.state, shown.needs]).toEqual(['needs_ack', null]);
    },
  );

  it('reads the gate needs of every listed plan in one query', async () => {
    const other = ulid();
    const needs = [{ id: other, gate_waiting: false, pr_held: true }];
    const p = pool({ list: [listRow(), listRow({ id: other })], needs });
    const { body } = await call(flagged(p), LIST_URL);
    expect(PlanList.parse(body).plans.map((x) => x.needs)).toEqual([null, 'pr_blocked']);
    const queries = p.calls.filter((c) => c.sql.includes('gate_waiting'));
    expect(queries.map((c) => c.params)).toEqual([[[PLAN, other]]]);
  });
});
