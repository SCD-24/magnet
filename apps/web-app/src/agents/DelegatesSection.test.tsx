import type { AgentDelegatesResponse } from '@magnet/api-contract';
import { fireEvent, render, screen } from '@testing-library/react';
import { ApiError, type Agent } from '../api';
import { ProfileConflictError } from '../agentsApi';
import { DelegatesSection, delegateOptions } from './DelegatesSection';

const SELF = '01ARZ3NDEKTSV4RRFFQ69G5FA0';
const ids = Array.from({ length: 10 }, (_, i) => `01ARZ3NDEKTSV4RRFFQ69G5FB${String(i)}`);
const OTHERS: Agent[] = ids.map((id, i) => ({
  id,
  handle: `@worker-${String(i)}`,
  status: 'active',
}));
const SELF_AGENT: Agent = { id: SELF, handle: '@lead', status: 'active', version: 2 };

function response(targets: string[], version = 2): AgentDelegatesResponse {
  return {
    agent_id: SELF,
    version,
    can_delegate_to: targets.map((agent_id) => ({
      agent_id,
      handle: `worker-${agent_id.slice(-1)}`,
    })),
  };
}

function setup(targets: string[] = [], agents: Agent[] = [SELF_AGENT, ...OTHERS]) {
  const api = {
    getAgentDelegates: jest.fn().mockResolvedValue(response(targets)),
    putAgentDelegates: jest.fn().mockResolvedValue(response([ids[0]!], 3)),
  };
  const onUnauthorized = jest.fn();
  render(
    <DelegatesSection
      api={api}
      agent={SELF_AGENT}
      agents={agents}
      onUnauthorized={onUnauthorized}
    />,
  );
  return { api, onUnauthorized };
}

const box = (handle: string): HTMLElement => screen.getByRole('checkbox', { name: handle });
const save = (): HTMLElement => screen.getByRole('button', { name: 'Save delegation targets' });

describe('delegateOptions', () => {
  it('excludes self and inactive agents, and keeps a saved target that is no longer listed', () => {
    const archived: Agent = { id: ids[1]!, handle: '@old', status: 'archived' };
    const options = delegateOptions([SELF_AGENT, OTHERS[0]!, archived], SELF, [
      { agent_id: ids[1]!, handle: 'old' },
      { agent_id: SELF, handle: 'lead' },
    ]);
    expect(options).toEqual([
      { id: ids[0], handle: '@worker-0' },
      { id: ids[1], handle: 'old' },
    ]);
  });
});

describe('DelegatesSection', () => {
  beforeEach(() => {
    window.localStorage.setItem('magnet.panel.open.delegation', '1');
  });
  afterEach(() => {
    window.localStorage.clear();
  });

  it('lists the other active agents as labelled checkboxes, never the agent itself', async () => {
    setup([ids[0]!]);
    expect(await screen.findByRole('group', { name: 'Can delegate to' })).toBeVisible();
    expect(screen.getAllByRole('checkbox')).toHaveLength(OTHERS.length);
    expect(screen.queryByRole('checkbox', { name: '@lead' })).toBeNull();
    expect(box('@worker-0')).toBeChecked();
    expect(screen.queryByRole('button', { name: 'Save delegation targets' })).toBeNull();
  });

  it('saves the picked ids with the loaded version and shows the saved state', async () => {
    const { api } = setup([ids[0]!]);
    await screen.findByRole('group', { name: 'Can delegate to' });
    fireEvent.click(box('@worker-1'));
    expect(save()).toBeEnabled();
    fireEvent.click(save());
    expect(api.putAgentDelegates).toHaveBeenCalledWith(SELF, [ids[0], ids[1]], 2);
    expect(await screen.findByText('Saved')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Save delegation targets' })).toBeNull();
  });

  it('disables unchecked boxes at 8 targets but keeps checked ones operable', async () => {
    setup(ids.slice(0, 8));
    await screen.findByRole('group', { name: 'Can delegate to' });
    expect(box('@worker-8')).toBeDisabled();
    expect(box('@worker-0')).toBeEnabled();
    fireEvent.click(box('@worker-0'));
    expect(box('@worker-8')).toBeEnabled();
  });

  it('shows a conflict with Reload, which loads the targets again', async () => {
    const { api } = setup();
    api.putAgentDelegates.mockRejectedValue(
      new ProfileConflictError({ ...SELF_AGENT, version: 5 }),
    );
    await screen.findByRole('group', { name: 'Can delegate to' });
    fireEvent.click(box('@worker-1'));
    fireEvent.click(save());
    expect(await screen.findByRole('alert')).toHaveTextContent(/changed elsewhere/);
    api.getAgentDelegates.mockResolvedValue(response([ids[2]!], 5));
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(await screen.findByRole('checkbox', { name: '@worker-2', checked: true })).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows a generic error when the save fails', async () => {
    const { api } = setup();
    api.putAgentDelegates.mockRejectedValue(new ApiError(400, 'unknown'));
    await screen.findByRole('group', { name: 'Can delegate to' });
    fireEvent.click(box('@worker-1'));
    fireEvent.click(save());
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save');
    expect(screen.queryByRole('button', { name: 'Reload' })).toBeNull();
  });

  it('reports a failed load with Retry and tells the session when it expired', async () => {
    const getAgentDelegates = jest
      .fn()
      .mockRejectedValueOnce(new ApiError(401, 'unauthorized'))
      .mockResolvedValue(response([]));
    const onUnauthorized = jest.fn();
    const api = { getAgentDelegates, putAgentDelegates: jest.fn() };
    render(
      <DelegatesSection
        api={api}
        agent={SELF_AGENT}
        agents={OTHERS}
        onUnauthorized={onUnauthorized}
      />,
    );
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load');
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('group', { name: 'Can delegate to' })).toBeVisible();
  });

  it('starts closed with a summary, and opens from the toggle, remembering the choice', async () => {
    window.localStorage.clear();
    setup([ids[0]!, ids[1]!, ids[2]!]);
    const toggle = await screen.findByRole('button', { name: /^Delegation: 3 of 8 agents/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveTextContent('@worker-0, @worker-1 +1');
    expect(screen.queryByRole('checkbox')).toBeNull();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getAllByRole('checkbox')).toHaveLength(OTHERS.length);
    expect(window.localStorage.getItem('magnet.panel.open.delegation')).toBe('1');
  });

  it('shows Save and Reset only while there are unsaved changes, and Reset drops them', async () => {
    setup([ids[0]!]);
    await screen.findByRole('group', { name: 'Can delegate to' });
    expect(screen.queryByRole('button', { name: 'Reset' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save delegation targets' })).toBeNull();
    fireEvent.click(box('@worker-1'));
    expect(screen.getByText('Unsaved changes')).toBeVisible();
    expect(screen.getByText('2 of 8')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    expect(box('@worker-1')).not.toBeChecked();
    expect(screen.queryByText('Unsaved changes')).toBeNull();
  });

  it('puts the saved targets first and filters by search above 6 agents', async () => {
    setup([ids[5]!]);
    await screen.findByRole('group', { name: 'Can delegate to' });
    expect(screen.getAllByRole('checkbox')[0]).toBe(box('@worker-5'));
    const search = screen.getByRole('searchbox', { name: 'Search agents' });
    fireEvent.change(search, { target: { value: 'worker-9' } });
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
    fireEvent.change(search, { target: { value: 'nobody' } });
    expect(screen.getByText('No agents match "nobody".')).toBeVisible();
    fireEvent.keyDown(search, { key: 'Escape' });
    expect(screen.getAllByRole('checkbox')).toHaveLength(OTHERS.length);
  });

  it('keeps the row order while boxes are ticked', async () => {
    setup([]);
    await screen.findByRole('group', { name: 'Can delegate to' });
    fireEvent.click(box('@worker-9'));
    expect(screen.getAllByRole('checkbox')[9]).toBe(box('@worker-9'));
  });
});
