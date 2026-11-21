import type { IncomingMessage, ServerResponse } from 'node:http';
import { PlanDetail, PlanList } from '@magnet/api-contract/plan-view';
import { fakePool } from '@magnet/db/testing';
import { ulid } from 'ulid';
import { describe, expect, it, vi } from 'vitest';
import { dispatchPlans, isPlansRoute, needsOf } from './plans.js';
import type { PlansDeps } from './plans.js';

const USER = ulid();
const AGENT = ulid();
const PLAN = ulid();
const AT = new Date('2026-01-01T00:00:00Z');
const SHA = 'a'.repeat(64);
const VIEW_SQL = 'SELECT runtime.plan_standards_view($1) AS r';

/** A quiet open plan as the list and the detail query read it. */
const planRow = {
  id: PLAN,
  agent_id: AGENT,
  repo_label: 'team/app',
  repo_key: 'git.example.org/team/app',
  status: 'open',
  status_reason: null,
  question: null,
  approval_required: false,
  approved_at: null,
  updated_at: AT,
  created_at: AT,
  tasks_total: 0,
  tasks_done: 0,
  ack_pending: false,
  thread_ids: [],
  request: 'Fix the parser.',
  goal: 'The parser accepts empty input.',
  out_of_scope: '',
  assumptions: '',
  impact: '',
  base_ref: 'main',
  base_sha: null,
  branch: null,
  risk: {},
  ship_mode: null,
  pr_url: null,
  pr_number: null,
  pushed_sha: null,
  tainted: false,
  version: 'f'.repeat(32),
};

/** What the view function answers for a plan whose repo document waits for the user. */
const pendingView = {
  groups: { coding: { max_file_lines: { value: 400, source: 'user' } } },
  notes: {},
  rules: { maxFileLines: 400 },
  repo: {
    sha256: SHA,
    state: 'pending',
    loosens: [{ group: 'coding', key: 'max_file_lines', user_value: 400, repo_value: 800 }],
    updated_at: AT.toISOString(),
  },
};

/** A pool that answers the plan queries and `view` for plan_standards_view. */
function pool(view: unknown) {
  return fakePool({
    handler: (sql) => {
      if (sql === VIEW_SQL) return view === null ? [{ r: null }] : [{ r: view }];
      if (sql.includes('tasks_total')) return [planRow];
      if (sql.includes('runtime.plan_version')) return [planRow];
      if (sql.includes('step.model_call')) return [{ rounds: 0, input_tokens: '0' }];
      return undefined;
    },
  });
}

async function call(d: PlansDeps, url: string) {
  const res = { writeHead: vi.fn(), end: vi.fn(), setHeader: vi.fn() };
  const path = new URL(url, 'http://x').pathname;
  const req = { method: 'GET', url } as IncomingMessage;
  await dispatchPlans(d, USER, req, path, res as unknown as ServerResponse);
  return JSON.parse(String(res.end.mock.calls[0]?.[0])) as Record<string, unknown>;
}

const viewCalls = (p: ReturnType<typeof fakePool>) => p.calls.filter((c) => c.sql === VIEW_SQL);

describe('plan standards in the Plan view', () => {
  it('matches the decide path for POST only', () => {
    expect(isPlansRoute('POST', `/v1/plans/${PLAN}/standards/decide`)).toBe(true);
    expect(isPlansRoute('GET', `/v1/plans/${PLAN}/standards/decide`)).toBe(false);
  });

  it('answers standards after every other need, and only when it is pending', () => {
    const quiet = {
      ...{ status: 'open', approval_required: false, approved_at: null, ack_pending: false },
      ...{ checks_pending: false, gate_waiting: false, pr_held: false },
    };
    expect(needsOf(quiet)).toBeNull();
    expect(needsOf(quiet, false)).toBeNull();
    expect(needsOf(quiet, true)).toBe('standards');
    expect(needsOf({ ...quiet, ack_pending: true }, true)).toBe('acknowledgement');
    expect(needsOf({ ...quiet, pr_held: true }, true)).toBe('pr_blocked');
    expect(needsOf({ ...quiet, gate_waiting: true }, true)).toBe('gate_ack');
    expect(needsOf({ ...quiet, checks_pending: true }, true)).toBe('checks');
    expect(needsOf({ ...quiet, approval_required: true }, true)).toBe('approval');
    expect(needsOf({ ...quiet, status: 'needs_user' }, true)).toBe('answer');
  });

  it('carries the standards of the detail and needs standards while the flag is on', async () => {
    const p = pool(pendingView);
    const body = await call({ pool: p.pool, nativeDevelopment: true }, `/v1/plans/${PLAN}`);
    const detail = PlanDetail.parse(body);
    expect(detail.needs).toBe('standards');
    expect(detail.standards?.repo).toMatchObject({ sha256: SHA, state: 'pending' });
    expect(detail.standards?.repo?.loosens).toEqual(pendingView.repo.loosens);
    expect(detail.standards?.merged?.groups).toEqual(pendingView.groups);
    expect(viewCalls(p).map((c) => c.params)).toEqual([[PLAN]]);
  });

  it('answers standards null and no need when the function answers NULL', async () => {
    const p = pool(null);
    const body = await call({ pool: p.pool, nativeDevelopment: true }, `/v1/plans/${PLAN}`);
    expect(PlanDetail.parse(body)).toMatchObject({ standards: null, needs: null });
  });

  it.each([false, undefined])('has no standards and no query with the flag %s', async (on) => {
    const p = pool(pendingView);
    const body = await call({ pool: p.pool, nativeDevelopment: on }, `/v1/plans/${PLAN}`);
    const detail = PlanDetail.parse(body);
    expect([detail.standards, detail.needs]).toEqual([undefined, null]);
    expect(viewCalls(p)).toHaveLength(0);
  });

  it('never computes standards for the list, whatever the flag', async () => {
    const p = pool(pendingView);
    const url = `/v1/agents/${AGENT}/plans`;
    const on = await call({ pool: p.pool, nativeDevelopment: true }, url);
    expect(PlanList.parse(on).plans.map((x) => x.needs)).toEqual([null]);
    expect(p.calls.some((c) => c.sql.includes('plan_standards_view'))).toBe(false);
  });
});
