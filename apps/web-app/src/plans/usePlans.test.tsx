import { act, renderHook, waitFor } from '@testing-library/react';
import { ApiError, type ThreadItem } from '../api';
import type { StreamFactory, StreamHandlers } from '../stream';
import type { PlanChecksView, PlanDetail, PlanListItem, PlansApi } from './plansApi';
import {
  CHECK_CAP_TEXT,
  CHECK_UNKNOWN_TEXT,
  GATE_CHANGED_TEXT,
  GATE_STEP_UP_TEXT,
  PLAN_CHANGED_TEXT,
  usePlan,
  usePlanChecks,
  usePlanGate,
  usePlans,
} from './usePlans';

const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const PLAN = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAX';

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
  thread_ids: [],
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
  thread_ids: [],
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

const APPROVED: PlanDetail = {
  ...DETAIL,
  needs: null,
  approved_at: '2026-11-17T10:05:00Z',
  version: 'v2',
};

function fakeStream(): { stream: StreamFactory; push: (item: ThreadItem) => void } {
  let handlers: StreamHandlers | null = null;
  const stream: StreamFactory = (given) => {
    handlers = given;
    return () => {
      handlers = null;
    };
  };
  return { stream, push: (item) => act(() => handlers?.onEvent(item)) };
}

const PLAN_OUTCOME: ThreadItem = {
  id: 'E1',
  type: 'tool.outcome',
  agent_id: AGENT,
  task_id: TASK,
  payload: { taskId: TASK, agentId: AGENT, toolRef: 'plan@1', action: 'create', status: 'ok' },
};

describe('usePlans', () => {
  it('loads the list and loads it again on a plan event', async () => {
    const listPlans = jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([ITEM]);
    const { stream, push } = fakeStream();
    const deps = { api: { listPlans }, agentId: AGENT, stream, onUnauthorized: jest.fn() };
    const { result } = renderHook(() => usePlans(deps));
    await waitFor(() => expect(listPlans).toHaveBeenCalledTimes(1));
    expect(listPlans).toHaveBeenCalledWith(AGENT, undefined);
    expect(result.current.needs).toBe(0);
    push(PLAN_OUTCOME);
    await waitFor(() => expect(result.current.plans).toEqual([ITEM]));
    expect(result.current.needs).toBe(1);
  });

  it('shows no plans after a rejected load and with no listPlans', async () => {
    const onUnauthorized = jest.fn();
    const listPlans = jest.fn().mockRejectedValue(new ApiError(500, 'unknown'));
    const rejected = renderHook(() =>
      usePlans({ api: { listPlans }, agentId: AGENT, onUnauthorized }),
    );
    await waitFor(() => expect(listPlans).toHaveBeenCalled());
    expect(rejected.result.current.plans).toEqual([]);
    const api = {} as Pick<PlansApi, 'listPlans'>;
    const missing = renderHook(() => usePlans({ api, agentId: AGENT, onUnauthorized }));
    await act(async () => undefined);
    expect(missing.result.current).toMatchObject({ plans: [], needs: 0 });
    expect(onUnauthorized).not.toHaveBeenCalled();
  });
});

function planApi(overrides: Partial<Record<keyof PlansApi, jest.Mock>> = {}) {
  return {
    getPlan: jest.fn().mockResolvedValue(DETAIL),
    approvePlan: jest.fn().mockResolvedValue(APPROVED),
    clearPlanRisk: jest.fn().mockResolvedValue(DETAIL),
    acknowledgeFinding: jest.fn().mockResolvedValue(DETAIL),
    ...overrides,
  };
}

async function renderPlan(api: ReturnType<typeof planApi>) {
  const view = renderHook(() => usePlan({ api, planId: PLAN, onUnauthorized: jest.fn() }));
  await waitFor(() => expect(view.result.current.plan).toEqual(DETAIL));
  return view;
}

describe('usePlan', () => {
  it('approves at the shown version and shows the answer', async () => {
    const api = planApi();
    const { result } = await renderPlan(api);
    await act(() => result.current.approve());
    expect(api.approvePlan).toHaveBeenCalledWith(PLAN, 'v1');
    expect(result.current).toMatchObject({ plan: APPROVED, error: null, busy: false });
  });

  it('reads the plan again and says so after a 409 plan_changed', async () => {
    const changed = new ApiError(409, 'conflict', 'plan_changed');
    const api = planApi({ approvePlan: jest.fn().mockRejectedValue(changed) });
    const { result } = await renderPlan(api);
    api.getPlan.mockResolvedValueOnce(APPROVED);
    await act(() => result.current.approve());
    await waitFor(() => expect(result.current.plan).toEqual(APPROVED));
    expect(api.getPlan).toHaveBeenCalledTimes(2);
    expect(result.current.error).toBe(PLAN_CHANGED_TEXT);
  });
});

const HASH = 'a'.repeat(64);
const CHECKS: PlanChecksView = {
  repo_key: 'repo-web',
  no_checks: false,
  approved: [],
  pending: [],
  runs: [],
};

function checksApi(overrides: Partial<Record<keyof PlansApi, jest.Mock>> = {}) {
  return {
    decideChecks: jest.fn().mockResolvedValue(CHECKS),
    setCheck: jest.fn().mockResolvedValue(CHECKS),
    removeCheck: jest.fn().mockResolvedValue(CHECKS),
    setRepoChecks: jest.fn().mockResolvedValue(CHECKS),
    ...overrides,
  };
}

describe('usePlanChecks', () => {
  it('sends each action and hands the answer to onChecks', async () => {
    const api = checksApi();
    const onChecks = jest.fn();
    const { result } = renderHook(() =>
      usePlanChecks({ api, planId: PLAN, onChecks, onUnauthorized: jest.fn() }),
    );
    await act(() => result.current.decide([HASH], []));
    expect(api.decideChecks).toHaveBeenCalledWith(PLAN, { approve: [HASH], reject: [] });
    await act(() => result.current.setEnabled('unit', false));
    expect(api.setCheck).toHaveBeenCalledWith(PLAN, 'unit', { enabled: false });
    await act(() => result.current.setPaths('unit', ['src']));
    expect(api.setCheck).toHaveBeenCalledWith(PLAN, 'unit', { paths: ['src'] });
    await act(() => result.current.remove('unit'));
    expect(api.removeCheck).toHaveBeenCalledWith(PLAN, 'unit');
    await act(() => result.current.setNoChecks(true));
    expect(api.setRepoChecks).toHaveBeenCalledWith(PLAN, { no_checks: true });
    expect(onChecks).toHaveBeenCalledTimes(5);
    expect(onChecks).toHaveBeenLastCalledWith(CHECKS);
    expect(result.current).toMatchObject({ busy: false, error: null });
  });

  it('says what a check_unknown and a check_cap failure mean, and does not update', async () => {
    const unknown = new ApiError(404, 'not_found', 'check_unknown');
    const cap = new ApiError(409, 'conflict', 'check_cap');
    const api = checksApi({
      removeCheck: jest.fn().mockRejectedValue(unknown),
      decideChecks: jest.fn().mockRejectedValue(cap),
    });
    const onChecks = jest.fn();
    const { result } = renderHook(() =>
      usePlanChecks({ api, planId: PLAN, onChecks, onUnauthorized: jest.fn() }),
    );
    await act(() => result.current.remove('unit'));
    expect(result.current.error).toBe(CHECK_UNKNOWN_TEXT);
    expect(CHECK_UNKNOWN_TEXT).toBe('These checks changed. Reload the plan.');
    await act(() => result.current.decide([HASH], []));
    expect(result.current.error).toBe(CHECK_CAP_TEXT);
    expect(CHECK_CAP_TEXT).toBe('This repository already has the most checks it can have.');
    expect(onChecks).not.toHaveBeenCalled();
  });

  it('calls onUnauthorized and shows no text for an unauthorized failure', async () => {
    const api = checksApi({
      setRepoChecks: jest.fn().mockRejectedValue(new ApiError(401, 'unauthorized')),
    });
    const onUnauthorized = jest.fn();
    const { result } = renderHook(() =>
      usePlanChecks({ api, planId: PLAN, onChecks: jest.fn(), onUnauthorized }),
    );
    await act(() => result.current.setNoChecks(true));
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(result.current.error).toBeNull();
  });
});

describe('usePlan setChecks', () => {
  it('replaces check_setup in the shown plan without a second fetch', async () => {
    const api = planApi();
    const { result } = await renderPlan(api);
    act(() => result.current.setChecks(CHECKS));
    expect(result.current.plan).toEqual({ ...DETAIL, check_setup: CHECKS });
    expect(api.getPlan).toHaveBeenCalledTimes(1);
  });
});

describe('usePlanGate', () => {
  const COMMIT = 'a'.repeat(40);
  const SWITCHES = { require_gate: true, force_with_lease: false };

  function gate(overrides: Partial<Record<'acknowledgeGate' | 'setDevGate', jest.Mock>> = {}) {
    const api = {
      acknowledgeGate: jest
        .fn()
        .mockResolvedValue({ state: 'passed', commit: COMMIT, acked_at: 'x' }),
      setDevGate: jest.fn().mockResolvedValue(SWITCHES),
      ...overrides,
    };
    const onReload = jest.fn();
    const onUnauthorized = jest.fn();
    const hook = renderHook(() =>
      usePlanGate({ api, planId: PLAN, agentId: AGENT, onReload, onUnauthorized }),
    );
    return { ...hook, api, onReload, onUnauthorized };
  }

  it('acknowledges the commit and reads the plan again', async () => {
    const { result, api, onReload } = gate();
    await act(() => result.current.acknowledge(COMMIT));
    expect(api.acknowledgeGate).toHaveBeenCalledWith(PLAN, COMMIT);
    expect(onReload).toHaveBeenCalledTimes(1);
    expect(result.current.error).toBeNull();
  });

  it.each(['gate_not_waiting', 'gate_changed'])('says the plan changed on %s', async (reason) => {
    const rejected = jest.fn().mockRejectedValue(new ApiError(409, 'conflict', reason));
    const { result, onReload } = gate({ acknowledgeGate: rejected });
    await act(() => result.current.acknowledge(COMMIT));
    expect(result.current.error).toBe(GATE_CHANGED_TEXT);
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it('keeps the answer of a switch and sets needsStepUp on step_up_required until the next action', async () => {
    const { result, api } = gate();
    await act(() => result.current.setSwitch({ force_with_lease: true }));
    expect(api.setDevGate).toHaveBeenCalledWith(AGENT, { force_with_lease: true });
    expect(result.current.devGate).toEqual(SWITCHES);
    api.setDevGate.mockRejectedValueOnce(new ApiError(403, 'step_up_required', 'step_up_required'));
    await act(() => result.current.setSwitch({ require_gate: false }));
    expect(result.current).toMatchObject({ error: GATE_STEP_UP_TEXT, needsStepUp: true });
    await act(() => result.current.setSwitch({ require_gate: true }));
    expect(result.current).toMatchObject({ error: null, needsStepUp: false });
  });

  it('shows the generic text of another failure and calls onUnauthorized for a 401', async () => {
    const failing = jest.fn().mockRejectedValue(new ApiError(500, 'unknown'));
    const { result } = gate({ setDevGate: failing });
    await act(() => result.current.setSwitch({ force_with_lease: true }));
    expect(result.current.error).toEqual(expect.any(String));
    expect(result.current.needsStepUp).toBe(false);
    const expired = jest.fn().mockRejectedValue(new ApiError(401, 'unauthorized'));
    const other = gate({ acknowledgeGate: expired });
    await act(() => other.result.current.acknowledge(COMMIT));
    expect(other.onUnauthorized).toHaveBeenCalledTimes(1);
    expect(other.result.current.error).toBeNull();
  });
});
