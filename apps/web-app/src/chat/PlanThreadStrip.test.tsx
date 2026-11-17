import { act, render, screen } from '@testing-library/react';
import type { Agent } from '../api';
import type { PlanListItem, PlansApi } from '../plans/plansApi';
import { PlanThreadStrip } from './PlanThreadStrip';

const AGENT: Agent = { id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', handle: 'atlas', status: 'active' };
const THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FAT';

const BASE: PlanListItem = {
  id: '01ARZ3NDEKTSV4RRFFQ69G5FAW',
  agent_id: AGENT.id,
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

const ANSWER: PlanListItem = {
  ...BASE,
  id: '01ARZ3NDEKTSV4RRFFQ69G5FAX',
  repo_label: 'api',
  status: 'needs_user',
  needs: 'answer',
  question: 'Keep <b>old</b> **routes**?',
};

const ACK: PlanListItem = {
  ...BASE,
  id: '01ARZ3NDEKTSV4RRFFQ69G5FAY',
  repo_label: 'docs',
  needs: 'acknowledgement',
};

const QUIET: PlanListItem = { ...BASE, id: '01ARZ3NDEKTSV4RRFFQ69G5FAZ', needs: null };

function strip(api: Pick<PlansApi, 'listPlans'>, threadId?: string, refreshKey: unknown = false) {
  return (
    <PlanThreadStrip
      api={api}
      agent={AGENT}
      threadId={threadId}
      refreshKey={refreshKey}
      onUnauthorized={jest.fn()}
    />
  );
}

async function show(api: Pick<PlansApi, 'listPlans'>, threadId?: string) {
  const view = render(strip(api, threadId));
  await act(async () => undefined);
  return view;
}

function listing(plans: PlanListItem[]) {
  return { listPlans: jest.fn().mockResolvedValue(plans) };
}

it('shows one line per waiting plan of the thread, read with the thread id', async () => {
  const api = listing([BASE, ANSWER, ACK, QUIET]);
  await show(api, THREAD);
  expect(api.listPlans).toHaveBeenCalledWith(AGENT.id, THREAD);
  expect(screen.getAllByRole('status').map((line) => line.textContent)).toEqual([
    'Plan for web waits for your approval. Open the Plans tab of @atlas to answer.',
    'Plan for api waits for your answer: Keep <b>old</b> **routes**? Open the Plans tab of @atlas to answer.',
    'Plan for docs has a finding for you to acknowledge. Open the Plans tab of @atlas to answer.',
  ]);
  expect(document.querySelector('b')).toBeNull();
});

it.each([
  ['a plan that needs nothing', () => listing([QUIET])],
  ['an empty list', () => listing([])],
  ['a rejecting listPlans', () => ({ listPlans: jest.fn().mockRejectedValue(new Error('down')) })],
  ['an api without listPlans', () => ({}) as Pick<PlansApi, 'listPlans'>],
])('shows nothing for %s', async (_name, api) => {
  const { container } = await show(api(), THREAD);
  expect(container).toBeEmptyDOMElement();
});

it('shows nothing and reads nothing without a thread id', async () => {
  const api = listing([BASE]);
  const { container } = await show(api);
  expect(api.listPlans).not.toHaveBeenCalled();
  expect(container).toBeEmptyDOMElement();
});

it('reads the plans of the same thread again when the refresh key changes', async () => {
  const api = listing([BASE]);
  const { rerender } = await show(api, THREAD);
  expect(api.listPlans).toHaveBeenCalledTimes(1);
  rerender(strip(api, THREAD, true));
  await act(async () => undefined);
  expect(api.listPlans).toHaveBeenCalledTimes(2);
  expect(api.listPlans).toHaveBeenLastCalledWith(AGENT.id, THREAD);
});
