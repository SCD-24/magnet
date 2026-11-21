import { describe, expect, it } from 'vitest';
import {
  CHECK_PATHS_MAX,
  CHECK_PROPOSALS_MAX,
  CHECKS_MAX_OTHER,
  CHECKS_MAX_SETUP,
} from './plan-checks.js';
import {
  CHECK_USER_ERROR_CODES,
  CheckProposalView,
  ClearPlanRiskBody,
  DecideChecksBody,
  DevUserSettings,
  httpsUrl,
  PLAN_LIST_MAX,
  PLAN_URL_MAX,
  PlanDetail,
  PlanChecksView,
  PlanList,
  PlanNeeds,
  PutDevUserSettingsBody,
  RepoCheckView,
  SetCheckBody,
  SetRepoChecksBody,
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

const HASH = 'c'.repeat(64);
const EMPTY_SHA = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

const APPROVED = {
  ...{ id: 'unit', tier: 'fast', command: 'pnpm test', script_text: 'vitest run' },
  ...{ script_sha256: HASH, approval_hash: HASH, paths: ['src'], affected_command: null },
  ...{ report_path: null, timeout_s: 600, enabled: true, approved_at: AT, script_bound: true },
};

const PROPOSAL = {
  ...{ check_id: 'unit', approval_hash: HASH, tier: 'fast', command: 'pnpm test' },
  ...{ script_text: 'vitest run', paths: [], affected_command: null, report_path: null },
  ...{ timeout_s: 600, source: 'proposed', replaces: false, previous: null },
  ...{ script_bound: true, proposed_at: AT },
};

const RESULT = {
  ...{ check_id: 'unit', attempt: 1, tier: 'fast', command: 'pnpm test', exit_code: 0 },
  ...{ duration_ms: 12, timed_out: false, ran: true, flaky: false, script_changed: false },
  output_tail: 'ok',
};

const RUN = {
  ...{ id: PLAN, kind: 'verify', scope: 'wave', wave: 1, commit_sha: SHA, state: 'passed' },
  ...{ error: null, created_at: AT, finished_at: AT, results: [RESULT] },
};

const CHECK_SETUP = {
  repo_key: 'example.org/Team/App',
  no_checks: false,
  approved: [APPROVED],
  pending: [PROPOSAL],
  runs: [RUN],
};

describe('PlanDetail check_setup', () => {
  it('parses with and without check_setup', () => {
    expect(PlanDetail.parse(DETAIL)).toEqual(DETAIL);
    const withSetup = { ...DETAIL, check_setup: CHECK_SETUP };
    expect(PlanDetail.parse(withSetup)).toEqual(withSetup);
  });

  it('takes needs checks', () => {
    expect(PlanNeeds.parse('checks')).toBe('checks');
  });

  it('refuses a 17th approved check and a 33rd proposal', () => {
    const approved = Array.from(
      { length: CHECKS_MAX_SETUP + CHECKS_MAX_OTHER + 1 },
      () => APPROVED,
    );
    const pending = Array.from({ length: CHECK_PROPOSALS_MAX + 1 }, () => PROPOSAL);
    const detail = (setup: object) => ({ ...DETAIL, check_setup: { ...CHECK_SETUP, ...setup } });
    expect(PlanDetail.safeParse(detail({ approved })).success).toBe(false);
    expect(PlanDetail.safeParse(detail({ pending })).success).toBe(false);
  });

  it('refuses an 11th run', () => {
    const runs = Array.from({ length: 11 }, () => RUN);
    expect(PlanDetail.safeParse({ ...DETAIL, check_setup: { ...CHECK_SETUP, runs } }).success).toBe(
      false,
    );
  });
});

describe('PlanDetail gate', () => {
  it('parses with a gate, dev_gate and pr_blocked', () => {
    const gate = {
      ...{ commit_sha: SHA, state: 'passed', required: true, remote_base_sha: BASE },
      ...{ clauses: [{ id: 'tasks', ok: true, detail: 'done' }], check_files: [] },
      ...{ computed_at: AT, acked_at: null },
    };
    const gated = { ...DETAIL, gate, dev_gate: { require_gate: true, force_with_lease: false } };
    expect(PlanDetail.parse(gated)).toEqual(gated);
    expect(PlanDetail.parse({ ...DETAIL, gate: null }).gate).toBeNull();
  });

  it('parses a reduced gate with an off clause and one without the new fields', () => {
    const clauses = [
      { id: 'tasks', ok: true, detail: 'done' },
      { id: 'checks', ok: true, detail: 'switched off', off: true },
    ];
    const gate = {
      ...{ commit_sha: SHA, state: 'passed', required: true, remote_base_sha: BASE },
      ...{ clauses, check_files: [], computed_at: AT, acked_at: null, reduced: true },
    };
    expect(PlanDetail.parse({ ...DETAIL, gate }).gate).toEqual(gate);
    const plain = { ...gate, clauses: [clauses[0]], reduced: undefined };
    const parsed = PlanDetail.parse({ ...DETAIL, gate: plain }).gate;
    expect(parsed?.reduced).toBeUndefined();
    expect(parsed?.clauses[0]?.off).toBeUndefined();
  });
});

describe('PlanDetail pr', () => {
  const PR_VIEW = {
    ...{ state: 'open', ci_state: 'pending', head_sha: SHA, summary: 'waiting', checked_at: AT },
    follow_up: { enabled: true, ends_at: AT },
  };

  it('parses with a pr block, a null pr and no pr', () => {
    expect(PlanDetail.parse({ ...DETAIL, pr: PR_VIEW }).pr).toEqual(PR_VIEW);
    expect(PlanDetail.parse({ ...DETAIL, pr: null }).pr).toBeNull();
    expect(PlanDetail.parse(DETAIL).pr).toBeUndefined();
  });

  it('refuses an unknown state and a summary over 2000 characters', () => {
    expect(PlanDetail.safeParse({ ...DETAIL, pr: { ...PR_VIEW, state: 'draft' } }).success).toBe(
      false,
    );
    const summary = 'x'.repeat(2001);
    expect(PlanDetail.safeParse({ ...DETAIL, pr: { ...PR_VIEW, summary } }).success).toBe(false);
  });
});

describe('DevUserSettings and PutDevUserSettingsBody', () => {
  it.each([0, 31, 1.5])('refuse follow_up_days %j', (days) => {
    expect(DevUserSettings.safeParse({ follow_up: true, follow_up_days: days }).success).toBe(
      false,
    );
    expect(PutDevUserSettingsBody.safeParse({ follow_up_days: days }).success).toBe(false);
  });

  it.each([1, 30])('take follow_up_days %j', (days) => {
    expect(DevUserSettings.safeParse({ follow_up: false, follow_up_days: days }).success).toBe(
      true,
    );
  });

  it('needs at least one field in the body', () => {
    expect(PutDevUserSettingsBody.safeParse({}).success).toBe(false);
    expect(PutDevUserSettingsBody.safeParse({ follow_up: false }).success).toBe(true);
    expect(PutDevUserSettingsBody.safeParse({ follow_up_days: 7 }).success).toBe(true);
  });
});

describe('RepoCheckView and CheckProposalView', () => {
  it('parse an unbound check and proposal', () => {
    const check = { ...APPROVED, script_text: '', script_sha256: EMPTY_SHA, script_bound: false };
    expect(RepoCheckView.parse(check)).toEqual(check);
    const proposal = { ...PROPOSAL, script_text: '', script_bound: false };
    expect(CheckProposalView.parse(proposal)).toEqual(proposal);
  });

  it('parses a proposal with previous and refuses replaces without it', () => {
    const previous = { tier: 'fast', command: 'pnpm lint', script_text: 'eslint .' };
    const bound = { ...previous, script_bound: true };
    const replacing = { ...PROPOSAL, source: 'changed', replaces: true, previous: bound };
    expect(CheckProposalView.parse(replacing)).toEqual(replacing);
    expect(CheckProposalView.safeParse({ ...replacing, previous: null }).success).toBe(false);
    expect(CheckProposalView.safeParse({ ...PROPOSAL, previous: bound }).success).toBe(false);
  });

  it('refuses a timeout of 0 and too many paths', () => {
    expect(RepoCheckView.safeParse({ ...APPROVED, timeout_s: 0 }).success).toBe(false);
    const paths = Array.from({ length: CHECK_PATHS_MAX + 1 }, () => 'src');
    expect(RepoCheckView.safeParse({ ...APPROVED, paths }).success).toBe(false);
  });
});

describe('check bodies', () => {
  it('DecideChecksBody takes distinct hashes', () => {
    const body = { approve: [HASH], reject: ['d'.repeat(64)] };
    expect(DecideChecksBody.parse(body)).toEqual(body);
  });

  it.each([
    [{ approve: [], reject: [] }],
    [{ approve: ['abc'], reject: [] }],
    [{ approve: [HASH], reject: [HASH] }],
  ])('DecideChecksBody refuses %j', (body) => {
    expect(DecideChecksBody.safeParse(body).success).toBe(false);
  });

  it('SetCheckBody takes one key and refuses an empty object', () => {
    expect(SetCheckBody.parse({ enabled: false })).toEqual({ enabled: false });
    expect(SetCheckBody.parse({ paths: ['src'] })).toEqual({ paths: ['src'] });
    expect(SetCheckBody.safeParse({}).success).toBe(false);
  });

  it('SetRepoChecksBody needs no_checks', () => {
    expect(SetRepoChecksBody.parse({ no_checks: true })).toEqual({ no_checks: true });
    expect(SetRepoChecksBody.safeParse({}).success).toBe(false);
  });

  it('lists the refusal codes', () => {
    expect(CHECK_USER_ERROR_CODES).toEqual([
      'plan_not_found',
      'check_unknown',
      'check_invalid',
      'check_cap',
    ]);
  });
});

describe('PlanDetail standards', () => {
  it('parses with and without the standards part', () => {
    expect(PlanDetail.parse(DETAIL)).toEqual(DETAIL);
    const view = {
      merged: null,
      repo: {
        sha256: 'c'.repeat(64),
        state: 'pending',
        loosens: [{ group: 'coding', key: 'notes', user_value: null, repo_value: 'Be kind.' }],
        updated_at: AT,
      },
    };
    const withStandards = { ...DETAIL, standards: view };
    expect(PlanDetail.parse(withStandards)).toEqual(withStandards);
    expect(PlanDetail.parse({ ...DETAIL, standards: null }).standards).toBeNull();
    expect(PlanNeeds.parse('standards')).toBe('standards');
  });
});

describe('PlanChecksView health', () => {
  const OK = {
    state: 'ok',
    slowest_tests: [{ check_id: 'unit', name: 'a slow test', median_ms: 900, runs: 5 }],
    flaky_tests: [{ check_id: 'unit', name: 'a flaky test', flaky_runs: 2, runs: 5 }],
    flaky_checks: [{ check_id: 'unit', flaky_runs: 2, runs: 5 }],
    over_budget: [{ check_id: 'unit', last_ms: 90, median_ms: 40, budget_ms: 60 }],
  };

  it('parses without the part, with ok and with unavailable', () => {
    expect(PlanChecksView.parse(CHECK_SETUP).health).toBeUndefined();
    expect(PlanChecksView.parse({ ...CHECK_SETUP, health: OK }).health).toEqual(OK);
    const off = { state: 'unavailable' };
    expect(PlanChecksView.parse({ ...CHECK_SETUP, health: off }).health).toEqual(off);
  });

  it('refuses unavailable that carries lists', () => {
    const bad = { state: 'unavailable', slowest_tests: [] };
    expect(PlanChecksView.safeParse({ ...CHECK_SETUP, health: bad }).success).toBe(false);
  });
});
