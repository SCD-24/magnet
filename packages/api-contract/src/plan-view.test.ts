import { describe, expect, it } from 'vitest';
import {
  ClearPlanRiskBody,
  httpsUrl,
  PLAN_LIST_MAX,
  PLAN_URL_MAX,
  PlanDetail,
  PlanList,
} from './plan-view.js';

const PLAN = '01J0000000000000000000000A';
const AGENT = '01HZY3V6Q8M2N4P5R7S9T0VWXY';
const SHA = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const AT = '2026-11-17T10:00:00.000Z';
const PR = 'https://example.org/pr/1';

const ITEM = {
  id: PLAN,
  agent_id: AGENT,
  repo_label: 'Team/App',
  status: 'needs_user',
  needs: 'answer',
  stalled: false,
  question: 'Which port?',
  tasks_total: 2,
  tasks_done: 1,
  thread_ids: ['th-1'],
  updated_at: AT,
};

const DETAIL = {
  ...{ id: PLAN, agent_id: AGENT, repo_key: 'example.org/Team/App', repo_label: 'Team/App' },
  ...{ status: 'open', status_reason: null, question: null, request: 'r', goal: 'g' },
  ...{ out_of_scope: 'o', assumptions: 'a', impact: 'i', base_ref: 'main', base_sha: BASE },
  branch: 'plan/app',
  risk: { deletes_data: false, changes_public_contract: true, changes_stored_format: false },
  ...{ approval_required: true, approved_at: AT, ship_mode: 'pr', pr_url: PR, pr_number: 1 },
  ...{ pushed_sha: null, tainted: false, version: '7', needs: null, stalled: null },
  ...{ thread_ids: [], created_at: AT, updated_at: AT },
  tasks: [
    {
      ...{ id: 't1', wave: 1, title: 'T', brief: 'b', files: ['a.ts'], shared_files: [] },
      ...{ complexity: 'low', done_when: 'd', status: 'done', block_reason: null },
      ...{ branch: null, verify_failures: 0 },
    },
  ],
  checks: [
    {
      ...{ id: 'c1', scope: 'wave', wave: 1, commit_sha: SHA, command: 'pnpm test' },
      ...{ exit_code: 0, summary: 'ok', source: 'runtime', at: AT },
    },
  ],
  reviews: [
    {
      ...{ id: 'r1', commit_sha: SHA, base_sha: BASE, context: 'c', status: 'recorded' },
      ...{ verdict: 'changes_requested', summary: 's', created_at: AT, recorded_at: AT },
    },
  ],
  findings: [
    {
      ...{ id: 'f1', review_id: 'r1', severity: 'blocking', file: 'a.ts', line: 3, text: 'x' },
      ...{ status: 'resolved', resolution_reason: 'why', fix_task_id: null },
      ...{ ack_required: true, acked_at: null },
    },
  ],
  notes: [{ id: 'n1', kind: 'decision', decision_kind: 'design', text: 'n', at: AT }],
  map: { text: 'm', updated_at: AT, tainted: false },
  usage: {
    ...{ rounds: 3, input_tokens: 10, output_tokens: 5 },
    ...{ cache_read_tokens: 2, cache_write_tokens: 1 },
  },
};

describe('PlanDetail and PlanList', () => {
  it('parse a full plan and a list', () => {
    expect(PlanDetail.parse(DETAIL)).toEqual(DETAIL);
    expect(PlanList.parse({ plans: [ITEM] })).toEqual({ plans: [ITEM] });
  });

  it('refuse an unknown status and a list over the cap', () => {
    expect(PlanDetail.safeParse({ ...DETAIL, status: 'done' }).success).toBe(false);
    expect(PlanList.safeParse({ plans: [{ ...ITEM, status: 'done' }] }).success).toBe(false);
    const plans = Array.from({ length: PLAN_LIST_MAX + 1 }, () => ITEM);
    expect(PlanList.safeParse({ plans }).success).toBe(false);
  });

  it.each(['http://example.org/pr/1', 'javascript:alert(1)', 'https://user:pw@example.org/x'])(
    'refuses pr_url %j',
    (prUrl) => {
      expect(PlanDetail.safeParse({ ...DETAIL, pr_url: prUrl }).success).toBe(false);
    },
  );
});

describe('httpsUrl', () => {
  it.each([
    'http://example.org/pr/1',
    'javascript:alert(1)',
    'https://user:pw@example.org/x',
    '',
    `https://example.org/${'a'.repeat(PLAN_URL_MAX + 1 - 'https://example.org/'.length)}`,
    'https://example.org/a b',
    42,
  ])('refuses %j', (value) => {
    expect(httpsUrl(value)).toBeNull();
  });

  it('returns an https URL unchanged', () => {
    expect(httpsUrl(PR)).toBe(PR);
  });
});

describe('ClearPlanRiskBody', () => {
  it('takes distinct known flags', () => {
    const body = { flags: ['deletes_data', 'changes_stored_format'], version: '7' };
    expect(ClearPlanRiskBody.parse(body)).toEqual(body);
  });

  it.each([[[]], [['deletes_data', 'deletes_data']], [['drops_tables']]])(
    'refuses flags %j',
    (flags) => {
      expect(ClearPlanRiskBody.safeParse({ flags, version: '7' }).success).toBe(false);
    },
  );
});
