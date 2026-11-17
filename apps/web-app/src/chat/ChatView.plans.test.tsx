import { act, fireEvent, render, screen } from '@testing-library/react';
import type { Agent, Api } from '../api';
import type { PlanDetail, PlanListItem } from '../plans/plansApi';
import { baseAppApi } from '../test/appHarness';
import { ChatView } from './ChatView';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active', version: 3 };

const ITEM: PlanListItem = {
  id: 'P1',
  agent_id: ATLAS.id,
  repo_label: 'team/web',
  status: 'open',
  needs: 'approval',
  stalled: false,
  question: null,
  tasks_total: 3,
  tasks_done: 1,
  thread_ids: [],
  updated_at: '2026-11-17T10:00:00Z',
};

const DETAIL: PlanDetail = {
  ...ITEM,
  repo_key: 'git.example.org/team/web',
  status_reason: null,
  request: 'Add a CSV export to the reports page.',
  goal: '',
  out_of_scope: '',
  assumptions: '',
  impact: '',
  base_ref: 'main',
  base_sha: null,
  branch: null,
  risk: { deletes_data: false, changes_public_contract: true, changes_stored_format: false },
  approval_required: true,
  approved_at: null,
  ship_mode: 'pr',
  pr_url: null,
  pr_number: null,
  pushed_sha: null,
  tainted: false,
  version: 'rev-1',
  created_at: ITEM.updated_at,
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

async function openPanel(listPlans: jest.Mock): Promise<void> {
  const api = baseAppApi({
    listPlans,
    getPlan: jest.fn().mockResolvedValue(DETAIL),
    getNotificationPrefs: jest.fn().mockResolvedValue({
      ...{ quietStartMin: null, quietEndMin: null },
      ...{ timezone: 'UTC', batchWindowSecs: 300 },
    }),
    listAllRoutines: jest.fn().mockResolvedValue([]),
  });
  await act(async () => {
    render(
      <ChatView
        agents={[ATLAS]}
        api={api as unknown as Api}
        stream={() => () => undefined}
        newId={() => 'ID'}
        stepUp={jest.fn()}
        onUnauthorized={jest.fn()}
      />,
    );
  });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Agent details', expanded: false }));
  });
}

function tabNames(): string[] {
  return screen.getAllByRole('tab').map((tab) => tab.textContent ?? '');
}

describe('ChatView agent panel plans', () => {
  it('shows the Plans tab of an agent with a plan, says it needs you and shows the plan', async () => {
    const listPlans = jest.fn().mockResolvedValue([ITEM]);
    await openPanel(listPlans);
    expect(listPlans).toHaveBeenCalledWith(ATLAS.id, undefined);
    await act(async () => {
      fireEvent.click(screen.getByRole('tab', { name: 'Plans needs you' }));
    });
    const panel = screen.getByRole('tabpanel', { name: 'Plans needs you' });
    expect(panel).toBeVisible();
    expect(screen.getByText('1 of 3 tasks done')).toBeVisible();
    expect(screen.getByText(DETAIL.request)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Approve plan' })).toBeInTheDocument();
  });

  it.each([
    ['an agent without plans', () => jest.fn().mockResolvedValue([])],
    ['a failing listPlans', () => jest.fn().mockRejectedValue(new Error('down'))],
  ])('keeps the three tabs for %s', async (_name, makeListPlans) => {
    const listPlans = makeListPlans();
    await openPanel(listPlans);
    expect(listPlans).toHaveBeenCalled();
    expect(tabNames()).toEqual(['Overview', 'Routines', 'Computer']);
  });
});
