import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { PlanChecksView, PlanDetail } from '@magnet/api-contract/plan-view';
import { fakePool } from '@magnet/db/testing';
import { ulid } from 'ulid';
import { describe, expect, it, vi } from 'vitest';
import { isPlanCheckRoute } from './plan-checks.js';
import { dispatchPlans, isPlansRoute } from './plans.js';
import type { PlansDeps } from './plans.js';

const AT = new Date('2026-01-01T00:00:00Z');
const USER = ulid();
const PLAN = ulid();
const REPO_KEY = 'git.example.org/team/app';
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const DECISION_URL = `/v1/plans/${PLAN}/checks/decision`;
const CHECK_URL = `/v1/plans/${PLAN}/checks/unit`;
const SETTING_URL = `/v1/plans/${PLAN}/checks/setting`;
const ROLE_SQL = 'SET LOCAL ROLE platform_api_plans';

/** A refusal as the pg driver raises it for RAISE EXCEPTION. */
const refusal = (message: string) => Object.assign(new Error(message), { code: 'P0001' });

/** What `runtime.dev_settings_for` answers for a repository: its no_checks value, if any. */
function repoValues(noChecks: unknown) {
  return noChecks === undefined ? {} : { no_checks: { value: noChecks, source: 'repo' } };
}

/** A pool whose plan lookup answers `plan` and whose function call answers `fn`. */
function pool(
  plan: unknown[] = [{ id: PLAN, repo_key: REPO_KEY }],
  fn: () => unknown = () => [{}],
) {
  return fakePool({
    handler: (sql) => {
      if (sql.includes('FROM runtime.plan p WHERE p.id = $1')) return plan;
      if (/^SELECT runtime\.repo_(check|setting)_/.test(sql)) return fn();
      if (sql.startsWith('SELECT runtime.dev_settings_for')) return [{ r: repoValues(true) }];
      return undefined;
    },
  });
}

function request(method: string, url: string, body: unknown) {
  const raw = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  return Object.assign(Readable.from(raw), { method, url }) as unknown as IncomingMessage;
}

/** Sends one request through dispatchPlans; the flag is on unless `deps` says otherwise. */
async function call(
  p: ReturnType<typeof fakePool>,
  method: string,
  url: string,
  body?: unknown,
  deps: Partial<PlansDeps> = { nativeDevelopment: true },
) {
  const res = { writeHead: vi.fn(), end: vi.fn(), setHeader: vi.fn() };
  const out = dispatchPlans(
    { pool: p.pool, ...deps },
    USER,
    request(method, url, body),
    url,
    res as unknown as ServerResponse,
  );
  await out;
  const sent = res.end.mock.calls[0]?.[0];
  return {
    status: res.writeHead.mock.calls[0]?.[0] as number | undefined,
    body: sent === undefined ? undefined : (JSON.parse(String(sent)) as Record<string, unknown>),
  };
}

/** An approved check as the checks query reads it. */
const approvedRow = (extra: Record<string, unknown> = {}) => ({
  ...{ id: 'unit', tier: 'fast', command: 'pnpm test', script_text: 'vitest run' },
  ...{ script_sha256: HASH_A, approval_hash: HASH_A, paths: ['src'], affected_command: null },
  ...{ report_path: null, timeout_s: 600, enabled: true, approved_at: AT, script_bound: true },
  ...extra,
});

/** A pending proposal as the proposals query reads it: it replaces the approved `unit`. */
const proposalRow = (extra: Record<string, unknown> = {}) => ({
  ...{ check_id: 'unit', approval_hash: HASH_B, tier: 'fast', command: 'pnpm test:unit' },
  ...{ script_text: '', paths: [], affected_command: null, report_path: null, timeout_s: 600 },
  ...{ source: 'changed', script_bound: false, proposed_at: AT, replaces: true },
  ...{ prev_tier: 'fast', prev_command: 'pnpm test', prev_script_text: 'vitest run' },
  ...{ prev_script_bound: true },
  ...extra,
});

const runRow = {
  ...{ id: ulid(), kind: 'verify', scope: 'wave', wave: 1, commit_sha: 'c'.repeat(40) },
  ...{ state: 'failed', error: null, created_at: AT, finished_at: AT },
};
const resultRow = {
  ...{ run_id: runRow.id, check_id: 'unit', attempt: 1, tier: 'fast', command: 'pnpm test' },
  ...{ exit_code: 1, duration_ms: 0, timed_out: false, ran: true, flaky: false },
  ...{ script_changed: false, output_tail: 'FAIL' },
};

/** The plan row as the detail query reads it. */
const planRow = {
  ...{ id: PLAN, agent_id: ulid(), repo_key: REPO_KEY, repo_label: 'team/app', status: 'open' },
  ...{ status_reason: null, question: null, request: 'r', goal: 'g', out_of_scope: '' },
  ...{ assumptions: '', impact: '', base_ref: null, base_sha: null, branch: null, risk: {} },
  ...{
    approval_required: false,
    approved_at: null,
    ship_mode: null,
    pr_url: null,
    pr_number: null,
  },
  ...{ pushed_sha: null, tainted: false, version: 'f'.repeat(32), ack_pending: false },
  ...{ thread_ids: [], created_at: AT, updated_at: AT },
};

/** The health of a repository whose health queries found no run. */
const EMPTY_HEALTH = {
  ...{ state: 'ok', slowest_tests: [], flaky_tests: [] },
  ...{ flaky_checks: [], over_budget: [] },
};

interface DetailRows {
  approved?: unknown[];
  pending?: unknown[];
  setting?: boolean;
  runs?: unknown[];
  results?: unknown[];
}

/** A pool whose detail and check queries answer by the table they read. */
function detailPool(rows: DetailRows) {
  return fakePool({
    handler: (sql) => {
      if (sql.includes('runtime.plan_version')) return [planRow];
      if (sql.startsWith('WITH runs AS')) return [];
      if (sql.includes('FROM runtime.repo_check c')) return rows.approved ?? [];
      if (sql.includes('FROM runtime.repo_check_proposal r')) return rows.pending ?? [];
      if (sql.startsWith('SELECT runtime.dev_settings_for'))
        return [{ r: repoValues(rows.setting) }];
      if (sql.includes('FROM runtime.verify_run')) return rows.runs ?? [];
      if (sql.includes('FROM runtime.verify_result')) return rows.results ?? [];
      return undefined;
    },
  });
}

const sqls = (p: ReturnType<typeof fakePool>) => p.calls.map((c) => c.sql);
const fnCalls = (p: ReturnType<typeof fakePool>) =>
  p.calls.filter((c) => /^SELECT runtime\.repo_(check|setting)_/.test(c.sql));

describe('plan check routes', () => {
  it('matches exactly the four methods and paths', () => {
    const routes = [
      ['POST', DECISION_URL],
      ['PATCH', CHECK_URL],
      ['DELETE', CHECK_URL],
      ['PUT', SETTING_URL],
    ] as const;
    for (const [method, url] of routes) {
      expect(isPlanCheckRoute(method, url)).toBe(true);
      expect(isPlansRoute(method, url)).toBe(true);
    }
    expect(isPlanCheckRoute('GET', CHECK_URL)).toBe(false);
    expect(isPlanCheckRoute('PUT', CHECK_URL)).toBe(false);
    expect(isPlanCheckRoute('POST', SETTING_URL)).toBe(false);
    expect(isPlanCheckRoute('PATCH', `/v1/plans/${PLAN}/checks`)).toBe(false);
    expect(isPlanCheckRoute('DELETE', `${CHECK_URL}/x`)).toBe(false);
  });

  it.each([
    [
      'POST',
      DECISION_URL,
      { approve: [HASH_A], reject: [HASH_B] },
      'SELECT runtime.repo_check_decide($1, $2::text[], $3::text[])',
      [REPO_KEY, [HASH_A], [HASH_B]],
    ],
    [
      'PATCH',
      CHECK_URL,
      { enabled: false, paths: ['src'] },
      'SELECT runtime.repo_check_set($1, $2, $3::boolean, $4::jsonb)',
      [REPO_KEY, 'unit', false, '["src"]'],
    ],
    [
      'PATCH',
      CHECK_URL,
      { enabled: true },
      'SELECT runtime.repo_check_set($1, $2, $3::boolean, $4::jsonb)',
      [REPO_KEY, 'unit', true, null],
    ],
    [
      'DELETE',
      CHECK_URL,
      undefined,
      'SELECT runtime.repo_check_remove($1, $2)',
      [REPO_KEY, 'unit'],
    ],
    [
      'PUT',
      SETTING_URL,
      { no_checks: true },
      'SELECT runtime.repo_setting_set($1, $2)',
      [REPO_KEY, true],
    ],
  ])(
    '%s %s takes the repo key from the plan, sets the role first, answers the checks view',
    async (method, url, body, sql, params) => {
      const p = pool();
      const { status, body: answer } = await call(p, method, url, body);
      expect(status).toBe(200);
      expect(PlanChecksView.parse(answer).repo_key).toBe(REPO_KEY);
      const all = sqls(p);
      const lookup = all.findIndex((s) => s.includes('FROM runtime.plan p WHERE p.id = $1'));
      expect(all.slice(0, 2)).toEqual(['BEGIN', "SELECT set_config('app.user_id', $1, true)"]);
      expect(p.calls[1]?.params).toEqual([USER]);
      expect(p.calls[lookup]?.params).toEqual([PLAN]);
      expect(all.indexOf(ROLE_SQL)).toBeGreaterThan(lookup);
      expect(all.indexOf(sql)).toBe(all.indexOf(ROLE_SQL) + 1);
      expect(fnCalls(p)).toHaveLength(1);
      expect(fnCalls(p)[0]?.params).toEqual(params);
      expect(all.at(-1)).toBe('COMMIT');
    },
  );

  it('answers no_checks from the setting row after the setting is switched', async () => {
    const { body } = await call(pool(), 'PUT', SETTING_URL, { no_checks: true });
    expect(PlanChecksView.parse(body).no_checks).toBe(true);
  });

  it('ignores a repo_key sent by the caller: the strict body refuses it', async () => {
    const p = pool();
    const { status, body } = await call(p, 'PUT', SETTING_URL, {
      no_checks: true,
      repo_key: 'git.example.org/other/repo',
    });
    expect([status, body?.code]).toEqual([422, 'invalid_body']);
    expect(fnCalls(p)).toHaveLength(0);
  });

  it.each([
    ['check_unknown', 404],
    ['check_invalid', 422],
    ['check_cap', 409],
    ['plan_not_found', 404],
  ])('answers the refusal %s with %i, rolls back and shows no view', async (code, httpStatus) => {
    const p = pool(undefined, () => refusal(code));
    const { status, body } = await call(p, 'DELETE', CHECK_URL);
    expect([status, body?.code]).toEqual([httpStatus, code]);
    expect(typeof body?.message).toBe('string');
    expect(sqls(p).at(-1)).toBe('ROLLBACK');
    expect(sqls(p).some((s) => s.includes('runtime.repo_check c'))).toBe(false);
  });

  it('sends a P0001 with an unknown message, or any other error, to the error path unechoed', async () => {
    for (const err of [refusal('secret detail'), new Error('connection lost')]) {
      const res = { writeHead: vi.fn(), end: vi.fn(), setHeader: vi.fn() };
      const out = dispatchPlans(
        { pool: pool(undefined, () => err).pool, nativeDevelopment: true },
        USER,
        request('DELETE', CHECK_URL, undefined),
        CHECK_URL,
        res as unknown as ServerResponse,
      );
      await expect(out).rejects.toBe(err);
      expect(res.end).not.toHaveBeenCalled();
    }
  });

  it('answers 404 plan_not_found for an unknown or foreign plan before any function call', async () => {
    const p = pool([]);
    const { status, body } = await call(p, 'PUT', SETTING_URL, { no_checks: true });
    expect([status, body?.code]).toEqual([404, 'plan_not_found']);
    expect(fnCalls(p)).toHaveLength(0);
    expect(sqls(p)).not.toContain(ROLE_SQL);
  });

  it.each([
    ['POST', DECISION_URL, {}, 'approve'],
    ['POST', DECISION_URL, { approve: [], reject: [] }, 'name at least one hash'],
    ['POST', DECISION_URL, { approve: [HASH_A], reject: [HASH_A] }, 'cannot be approved'],
    ['POST', DECISION_URL, { approve: ['nope'], reject: [] }, 'approve'],
    ['PATCH', CHECK_URL, {}, 'name enabled or paths'],
    ['PATCH', CHECK_URL, { enabled: 'yes' }, 'enabled'],
    ['PUT', SETTING_URL, {}, 'no_checks'],
    ['PUT', SETTING_URL, undefined, 'expected object'],
  ])(
    'answers 422 invalid_body for %s %s %j with the first issue and calls nothing',
    async (m, url, b, text) => {
      const p = pool();
      const { status, body } = await call(p, m, url, b);
      expect([status, body?.code]).toEqual([422, 'invalid_body']);
      expect(String(body?.message)).toContain(text);
      expect(fnCalls(p)).toHaveLength(0);
    },
  );

  it.each([
    ['POST', '/v1/plans/not-an-id/checks/decision'],
    ['PUT', '/v1/plans/not-an-id/checks/setting'],
    ['PATCH', `/v1/plans/${PLAN}/checks/Bad_Id`],
    ['DELETE', `/v1/plans/${PLAN}/checks/${'a'.repeat(33)}`],
    ['DELETE', `/v1/plans/${PLAN}/checks/-x`],
  ])('answers 400 invalid_id for %s %s and reads nothing', async (method, url) => {
    const p = pool();
    const { status, body } = await call(p, method, url, {});
    expect([status, body?.code]).toEqual([400, 'invalid_id']);
    expect(p.calls).toHaveLength(0);
  });

  it.each([{ nativeDevelopment: false }, {}])(
    'answers 404 not_found for all four routes with the flag off (%j) and touches nothing',
    async (deps) => {
      const p = pool();
      const routes = [
        ['POST', DECISION_URL, { approve: [HASH_A], reject: [] }],
        ['PATCH', CHECK_URL, { enabled: true }],
        ['DELETE', CHECK_URL, undefined],
        ['PUT', SETTING_URL, { no_checks: true }],
      ] as const;
      for (const [method, url, body] of routes) {
        const answer = await call(p, method, url, body, deps);
        expect([answer.status, answer.body?.code]).toEqual([404, 'not_found']);
      }
      expect(p.calls).toHaveLength(0);
    },
  );
});

describe('plan detail check_setup', () => {
  it('answers the detail with check_setup: approved, pending with previous, runs and results', async () => {
    const p = detailPool({
      approved: [approvedRow(), approvedRow({ id: 'lint', script_text: '', script_bound: false })],
      pending: [
        proposalRow(),
        proposalRow({ check_id: 'e2e', replaces: false, source: 'proposed' }),
      ],
      setting: true,
      runs: [runRow],
      results: [resultRow],
    });
    const { body } = await call(p, 'GET', `/v1/plans/${PLAN}`);
    const detail = PlanDetail.parse(body);
    expect(detail.needs).toBe('checks');
    const setup = detail.check_setup;
    expect(setup).toMatchObject({ repo_key: 'git.example.org/team/app', no_checks: true });
    expect(setup?.approved.map((c) => [c.id, c.script_bound])).toEqual([
      ['unit', true],
      ['lint', false],
    ]);
    expect(setup?.pending[0]).toMatchObject({
      ...{ check_id: 'unit', replaces: true, script_bound: false, script_text: '' },
      previous: { tier: 'fast', command: 'pnpm test', script_text: 'vitest run' },
    });
    expect(setup?.pending[1]).toMatchObject({ replaces: false, previous: null });
    expect(setup?.runs[0]?.results[0]).toMatchObject({ check_id: 'unit', output_tail: 'FAIL' });
    const results = p.calls.find((c) => c.sql.includes('FROM runtime.verify_result'));
    expect(results?.params).toEqual([[runRow.id], 4000]);
    const runs = p.calls.find((c) => c.sql.includes('FROM runtime.verify_run'));
    expect(runs?.params).toEqual([PLAN]);
    expect(setup?.health).toEqual(EMPTY_HEALTH);
  });

  it('answers check_setup with empty lists for a repository with no check at all', async () => {
    const p = detailPool({});
    const detail = PlanDetail.parse((await call(p, 'GET', `/v1/plans/${PLAN}`)).body);
    expect(detail.check_setup).toEqual({
      repo_key: 'git.example.org/team/app',
      no_checks: false,
      approved: [],
      pending: [],
      runs: [],
      health: { ...EMPTY_HEALTH },
    });
    expect(detail.needs).toBeNull();
    expect(p.calls.some((c) => c.sql.includes('FROM runtime.verify_result'))).toBe(false);
  });
});
