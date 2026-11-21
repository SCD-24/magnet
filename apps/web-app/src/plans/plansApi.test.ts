import type { PlanChecksView, PlanDetail, PlanListItem } from '@magnet/api-contract/plan-view';
import { ApiError } from '../api';
import { plansApi } from './plansApi';

const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const PLAN = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const FINDING = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
const PLAN_URL = `http://api/v1/plans/${PLAN}`;
const LIST_URL = `http://api/v1/agents/${AGENT}/plans`;

const fetchMock = jest.fn();

function reply(status: number, body?: unknown): void {
  fetchMock.mockResolvedValueOnce({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });
}

function lastCall(): { url: string; method: string; body?: string } {
  const [url, init] = fetchMock.mock.calls.at(-1);
  return { url, method: init.method, body: init.body };
}

const api = plansApi({ apiUrl: 'http://api', ingestionUrl: 'http://i', getToken: () => 't' });

const ITEM: PlanListItem = {
  id: PLAN,
  agent_id: AGENT,
  repo_label: 'web',
  status: 'open',
  needs: 'approval',
  stalled: false,
  question: null,
  tasks_total: 2,
  tasks_done: 1,
  thread_ids: [THREAD],
  updated_at: '2026-11-17T10:00:00Z',
};

const DETAIL: PlanDetail = {
  id: PLAN,
  agent_id: AGENT,
  repo_label: 'web',
  status: 'open',
  needs: 'approval',
  stalled: false,
  question: null,
  thread_ids: [THREAD],
  updated_at: '2026-11-17T10:00:00Z',
  repo_key: 'repo-web',
  status_reason: null,
  request: 'Add a button',
  goal: 'A button',
  out_of_scope: '',
  assumptions: '',
  impact: '',
  base_ref: null,
  base_sha: null,
  branch: null,
  risk: { deletes_data: true, changes_public_contract: false, changes_stored_format: false },
  approval_required: true,
  approved_at: null,
  ship_mode: null,
  pr_url: null,
  pr_number: null,
  pushed_sha: null,
  tainted: false,
  version: 'v1',
  created_at: '2026-11-17T09:00:00Z',
  tasks: [],
  checks: [],
  reviews: [],
  findings: [],
  notes: [],
  map: null,
  usage: {
    rounds: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
  },
};

const HASH = 'a'.repeat(64);
const CHECKS: PlanChecksView = {
  repo_key: 'repo-web',
  no_checks: false,
  approved: [],
  pending: [],
  runs: [],
};

beforeEach(() => {
  fetchMock.mockReset();
  (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;
});

describe('plansApi', () => {
  it('lists the plans of an agent, of one thread only when given', async () => {
    reply(200, { plans: [ITEM] });
    await expect(api.listPlans(AGENT)).resolves.toEqual([ITEM]);
    expect(lastCall()).toMatchObject({ url: LIST_URL, method: 'GET' });

    reply(200, { plans: [] });
    await expect(api.listPlans(AGENT, THREAD)).resolves.toEqual([]);
    expect(lastCall()).toMatchObject({ url: `${LIST_URL}?thread=${THREAD}`, method: 'GET' });
  });

  it('reads a plan and sends the three actions', async () => {
    reply(200, DETAIL);
    await expect(api.getPlan(PLAN)).resolves.toEqual(DETAIL);
    expect(lastCall()).toMatchObject({ url: PLAN_URL, method: 'GET' });

    reply(200, DETAIL);
    await expect(api.approvePlan(PLAN, 'v1')).resolves.toEqual(DETAIL);
    expect(lastCall()).toEqual({
      url: `${PLAN_URL}/approve`,
      method: 'POST',
      body: JSON.stringify({ version: 'v1' }),
    });

    reply(200, DETAIL);
    await expect(api.clearPlanRisk(PLAN, ['deletes_data'], 'v1')).resolves.toEqual(DETAIL);
    expect(lastCall()).toEqual({
      url: `${PLAN_URL}/risk/clear`,
      method: 'POST',
      body: JSON.stringify({ flags: ['deletes_data'], version: 'v1' }),
    });

    reply(200, DETAIL);
    await expect(api.acknowledgeFinding(PLAN, FINDING)).resolves.toEqual(DETAIL);
    expect(lastCall()).toEqual({
      url: `${PLAN_URL}/findings/${FINDING}/acknowledge`,
      method: 'POST',
      body: '{}',
    });
  });

  it('rejects a reply that does not match the schema and surfaces a conflict as an ApiError', async () => {
    reply(200, { plans: [{ id: 1 }] });
    await expect(api.listPlans(AGENT)).rejects.toThrow();
    reply(200, { ...DETAIL, pr_url: 'http://example.test/pr/1' });
    await expect(api.getPlan(PLAN)).rejects.toThrow();
    reply(409, { code: 'plan_changed' });
    await expect(api.approvePlan(PLAN, 'v1')).rejects.toBeInstanceOf(ApiError);
  });

  it('sends the standards decision and returns the parsed plan', async () => {
    const sha256 = 'c'.repeat(64);
    reply(200, DETAIL);
    await expect(api.decideStandards(PLAN, { sha256, approve: true })).resolves.toEqual(DETAIL);
    expect(lastCall()).toEqual({
      url: `${PLAN_URL}/standards/decide`,
      method: 'POST',
      body: JSON.stringify({ sha256, approve: true }),
    });
    expect(() => api.decideStandards(PLAN, { sha256: 'short', approve: true })).toThrow();
    reply(409, { code: 'standards_changed' });
    await expect(api.decideStandards(PLAN, { sha256, approve: false })).rejects.toMatchObject({
      status: 409,
      reason: 'standards_changed',
    });
  });

  it('sends the four check calls and returns the parsed checks', async () => {
    reply(200, CHECKS);
    await expect(api.decideChecks(PLAN, { approve: [HASH], reject: [] })).resolves.toEqual(CHECKS);
    expect(lastCall()).toEqual({
      url: `${PLAN_URL}/checks/decision`,
      method: 'POST',
      body: JSON.stringify({ approve: [HASH], reject: [] }),
    });

    reply(200, CHECKS);
    await expect(api.setCheck(PLAN, 'unit', { enabled: false })).resolves.toEqual(CHECKS);
    expect(lastCall()).toEqual({
      url: `${PLAN_URL}/checks/unit`,
      method: 'PATCH',
      body: JSON.stringify({ enabled: false }),
    });

    reply(200, CHECKS);
    await expect(api.removeCheck(PLAN, 'unit')).resolves.toEqual(CHECKS);
    expect(lastCall()).toEqual({
      url: `${PLAN_URL}/checks/unit`,
      method: 'DELETE',
      body: undefined,
    });

    reply(200, CHECKS);
    await expect(api.setRepoChecks(PLAN, { no_checks: true })).resolves.toEqual(CHECKS);
    expect(lastCall()).toEqual({
      url: `${PLAN_URL}/checks/setting`,
      method: 'PUT',
      body: JSON.stringify({ no_checks: true }),
    });
  });

  it('refuses a bad check body and a bad reply, and surfaces check_unknown as an ApiError', async () => {
    expect(() => api.decideChecks(PLAN, { approve: [HASH], reject: [HASH] })).toThrow();
    reply(200, { ...CHECKS, approved: [{ id: 'x' }] });
    await expect(api.removeCheck(PLAN, 'unit')).rejects.toThrow();
    reply(404, { code: 'check_unknown' });
    await expect(api.removeCheck(PLAN, 'unit')).rejects.toBeInstanceOf(ApiError);
  });

  it('acknowledges a gate by commit and reads and sets the gate switches of an agent', async () => {
    const commit = 'a'.repeat(40);
    const acked = { state: 'passed', commit, acked_at: '2026-11-17T10:00:00Z' };
    reply(200, acked);
    await expect(api.acknowledgeGate?.(PLAN, commit)).resolves.toEqual(acked);
    expect(lastCall()).toEqual({
      url: `${PLAN_URL}/gate/acknowledge`,
      method: 'POST',
      body: JSON.stringify({ commit }),
    });

    const gate = { require_gate: true, force_with_lease: false };
    reply(200, gate);
    await expect(api.getDevGate?.(AGENT)).resolves.toEqual(gate);
    expect(lastCall()).toMatchObject({
      url: `http://api/v1/agents/${AGENT}/dev-gate`,
      method: 'GET',
    });

    reply(200, { ...gate, force_with_lease: true });
    await api.setDevGate?.(AGENT, { force_with_lease: true });
    expect(lastCall()).toEqual({
      url: `http://api/v1/agents/${AGENT}/dev-gate`,
      method: 'PUT',
      body: JSON.stringify({ force_with_lease: true }),
    });
  });

  it('refuses a bad gate body and surfaces step_up_required and gate_changed as ApiErrors', async () => {
    await expect(api.acknowledgeGate?.(PLAN, 'short')).rejects.toThrow();
    await expect(api.setDevGate?.(AGENT, {})).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
    reply(403, { code: 'step_up_required' });
    await expect(api.setDevGate?.(AGENT, { require_gate: false })).rejects.toMatchObject({
      code: 'step_up_required',
    });
    reply(409, { code: 'gate_changed' });
    await expect(api.acknowledgeGate?.(PLAN, 'a'.repeat(40))).rejects.toMatchObject({
      reason: 'gate_changed',
    });
  });
});
