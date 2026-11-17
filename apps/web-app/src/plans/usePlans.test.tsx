import { act, renderHook, waitFor } from '@testing-library/react';
import { ApiError, type ThreadItem } from '../api';
import type { StreamFactory, StreamHandlers } from '../stream';
import type { PlanDetail, PlanListItem, PlansApi } from './plansApi';
import { PLAN_CHANGED_TEXT, usePlan, usePlans } from './usePlans';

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
