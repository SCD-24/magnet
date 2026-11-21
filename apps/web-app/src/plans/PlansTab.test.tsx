import { fireEvent, render, screen } from '@testing-library/react';
import { ApiError, type Agent } from '../api';
import type { PlanDetail, PlanListItem } from './plansApi';
import { REQUIRE_GATE_LABEL } from './PlanGateSettings';
import { PlansTab, STALLED_TEXT } from './PlansTab';

const AGENT: Agent = { id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', handle: 'builder', status: 'active' };

const ITEM: PlanListItem = {
  id: 'P1',
  agent_id: AGENT.id,
  repo_label: 'web',
  status: 'open',
  needs: null,
  stalled: null,
  question: null,
  tasks_total: 4,
  tasks_done: 1,
  thread_ids: [],
  updated_at: '2026-11-17T10:00:00Z',
};

/** The plan detail the api answers for a listed plan. */
function detail(item: PlanListItem): PlanDetail {
  return {
    ...item,
    repo_key: `repo-${item.repo_label}`,
    status_reason: null,
    request: `Request of ${item.repo_label}`,
    goal: '',
    out_of_scope: '',
    assumptions: '',
    impact: '',
    base_ref: null,
    base_sha: null,
    branch: null,
    risk: { deletes_data: false, changes_public_contract: false, changes_stored_format: false },
    approval_required: false,
    approved_at: null,
    ship_mode: null,
    pr_url: null,
    pr_number: null,
    pushed_sha: null,
    tainted: false,
    version: 'v1',
    created_at: item.updated_at,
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
}

function renderTab(
  plans: PlanListItem[],
  onOpenThread = jest.fn(),
  stepUp?: jest.Mock,
  extra: Partial<PlanDetail> = {},
) {
  const byId = new Map(plans.map((plan) => [plan.id, { ...detail(plan), ...extra }]));
  const api = {
    listPlans: jest.fn().mockResolvedValue(plans),
    getPlan: jest.fn((id: string) => Promise.resolve(byId.get(id) as PlanDetail)),
    approvePlan: jest.fn(),
    clearPlanRisk: jest.fn(),
    acknowledgeFinding: jest.fn(),
    decideChecks: jest.fn(),
    setCheck: jest.fn(),
    removeCheck: jest.fn(),
    setRepoChecks: jest.fn(),
    acknowledgeGate: jest.fn(),
    getDevGate: jest.fn(),
    setDevGate: jest.fn(),
    decideStandards: jest.fn(),
  };
  render(
    <PlansTab
      api={api}
      agent={AGENT}
      plans={plans}
      onUnauthorized={jest.fn()}
      onOpenThread={onOpenThread}
      stepUp={stepUp}
    />,
  );
  return api;
}

describe('PlansTab', () => {
  it('lists the plans with status, progress, needs and stalled texts', async () => {
    const waiting = { ...ITEM, id: 'P2', repo_label: 'api', needs: 'approval' as const };
    const stalled = { ...ITEM, id: 'P3', repo_label: 'docs', stalled: true };
    renderTab([ITEM, waiting, stalled]);
    expect(screen.getAllByText('In progress')).toHaveLength(3);
    expect(screen.getAllByText('1 of 4 tasks done')).toHaveLength(3);
    expect(screen.getByText('waits for your approval')).toBeInTheDocument();
    expect(screen.getAllByText(STALLED_TEXT)).toHaveLength(1);
    expect(await screen.findByText('Request of api')).toBeInTheDocument();
  });

  it('opens the newest plan when none needs the user', async () => {
    const newer = { ...ITEM, id: 'P2', repo_label: 'api', updated_at: '2026-11-17T11:00:00Z' };
    const api = renderTab([ITEM, newer]);
    expect(await screen.findByText('Request of api')).toBeInTheDocument();
    expect(api.getPlan).toHaveBeenCalledWith('P2');
  });

  it('calls back with the first thread id from Open conversation', async () => {
    const onOpenThread = jest.fn();
    const threaded = { ...ITEM, id: 'P2', thread_ids: ['T1', 'T2'] };
    renderTab([ITEM, threaded], onOpenThread);
    const buttons = screen.getAllByRole('button', { name: /open conversation/i });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]);
    expect(onOpenThread).toHaveBeenCalledWith('T1');
    await screen.findByText('Request of web');
  });

  it('says so when there are no plans', () => {
    renderTab([]);
    expect(screen.getByText('No plans yet.')).toBeInTheDocument();
  });

  it('passes stepUp to the gate switches: switching the gate off asks to verify and starts it', async () => {
    const stepUp = jest.fn().mockResolvedValue(undefined);
    const dev_gate = { require_gate: true, force_with_lease: false };
    const api = renderTab([ITEM], jest.fn(), stepUp, { dev_gate });
    api.setDevGate.mockRejectedValue(new ApiError(403, 'step_up_required', 'step_up_required'));
    fireEvent.click(await screen.findByRole('switch', { name: REQUIRE_GATE_LABEL }));
    fireEvent.click(await screen.findByRole('button', { name: 'Verify and switch off' }));
    expect(stepUp).toHaveBeenCalledWith({ approvalId: '', threadId: '', agentId: AGENT.id });
  });
});
