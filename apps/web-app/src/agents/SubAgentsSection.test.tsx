import type { SubAgentView } from '@magnet/api-contract';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SubAgentsProvider, SubAgentsSection } from './SubAgentsSection';
import { SUB_AGENTS_REFRESH_MS, SUB_AGENTS_SETTLE_DELAYS_MS } from './useSubAgents';

const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAA';
const PREFIX = '01ARZ3NDEKTSV4RRFFQ69G5FA';

function sub(id: string, name: string, over: Partial<SubAgentView> = {}): SubAgentView {
  return {
    id: `${PREFIX}${id}`,
    name,
    status: 'running',
    depth: 1,
    parent_sub_agent_id: null,
    tools: [{ tool_id: 'mail', actions: ['send', 'read'] }],
    skills: [{ key: 'sk1', name: 'Summarise' }],
    isolation: 'none',
    workspace_path: null,
    workspace_changed: null,
    model_provider: null,
    model_id: null,
    model_tier: null,
    model_source: null,
    created_at: '2030-01-01T00:00:00Z',
    ended_at: null,
    ...over,
  };
}

const MIXED = [
  sub('V', 'alpha'),
  sub('W', 'beta', { status: 'failed', tools: [], skills: [] }),
  sub('X', 'gamma', { status: 'completed' }),
  sub('Y', 'alpha-child', { depth: 2, parent_sub_agent_id: `${PREFIX}V`, status: 'timed_out' }),
];

const toggle = (): HTMLElement => screen.getByRole('button', { name: /sub-agents?/ });

/** A key press as a browser handles it on a native button: activation unless it was prevented. */
function press(element: HTMLElement, key: 'Enter' | ' '): void {
  const allowed = fireEvent.keyDown(element, { key });
  fireEvent.keyUp(element, { key });
  if (allowed && element instanceof HTMLButtonElement && !element.disabled)
    fireEvent.click(element);
}

describe('SubAgentsSection', () => {
  it('starts as one summary line and opens to the list with statuses, tools and skills', async () => {
    const load = jest.fn().mockResolvedValue({ sub_agents: MIXED });
    render(<SubAgentsSection taskId={TASK} load={load} />);
    expect(await screen.findByRole('button', { name: '4 sub-agents · 1 running' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    expect(load).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledWith(TASK);
    expect(document.querySelectorAll('li.sub-agent')).toHaveLength(0);
    fireEvent.click(toggle());
    const rows = [...document.querySelectorAll<HTMLElement>('li.sub-agent')];
    expect(rows.map((row) => row.querySelector('.sub-agent-name')?.textContent)).toEqual([
      'alpha',
      'alpha-child',
      'beta',
      'gamma',
    ]);
    const label = (row: HTMLElement) => row.querySelector('.sub-agent-status')?.textContent;
    expect(rows.map(label)).toEqual(['Running', 'Timed out', 'Failed', 'Done']);
    expect(within(rows[0]).getAllByText(/mail/)[0]).toHaveTextContent('send, read');
    expect(within(rows[0]).getAllByText('Summarise').length).toBeGreaterThan(0);
    expect(within(rows[2]).getAllByText('None')).toHaveLength(2);
  });

  it.each([
    ['decision', 'picked by the decider'],
    ['rule', 'picked by the complexity rule'],
    ['parent', 'same as the parent'],
  ] as const)('shows the model, tier and a %s source in plain words', async (source, words) => {
    const model = {
      model_provider: 'anthropic',
      model_id: 'claude-x',
      model_tier: 'fast' as const,
    };
    const load = jest
      .fn()
      .mockResolvedValue({ sub_agents: [sub('V', 'alpha', { ...model, model_source: source })] });
    render(<SubAgentsSection taskId={TASK} load={load} />);
    fireEvent.click(await screen.findByRole('button', { name: /sub-agent/ }));
    const details = document.querySelector('dl.sub-agent-details');
    expect(within(details as HTMLElement).getByText('Model')).toBeInTheDocument();
    expect(screen.getByText(`anthropic/claude-x · fast tier · ${words}`)).toBeInTheDocument();
  });

  it('adds no model label to a row whose model fields are all null', async () => {
    const load = jest.fn().mockResolvedValue({ sub_agents: [sub('V', 'alpha')] });
    render(<SubAgentsSection taskId={TASK} load={load} />);
    fireEvent.click(await screen.findByRole('button', { name: /sub-agent/ }));
    expect(screen.queryByText('Model')).not.toBeInTheDocument();
    expect(document.querySelectorAll('dl.sub-agent-details dt')).toHaveLength(2);
  });

  it('nests a sub-agent under the sub-agent that created it', async () => {
    const load = jest.fn().mockResolvedValue({ sub_agents: MIXED });
    render(<SubAgentsSection taskId={TASK} load={load} />);
    fireEvent.click(await screen.findByRole('button', { name: /sub-agents/ }));
    const child = screen.getByText('alpha-child').closest('li.sub-agent');
    const parent = screen.getByText('alpha').closest('li.sub-agent');
    expect(child?.parentElement).toHaveClass('sub-agent-children');
    expect(child?.parentElement?.closest('li.sub-agent')).toBe(parent);
    expect(screen.getByText('beta').closest('ul')).not.toHaveClass('sub-agent-children');
  });

  it('toggles from the keyboard with Enter and Space and reports aria-expanded', async () => {
    const load = jest.fn().mockResolvedValue({ sub_agents: [sub('V', 'alpha')] });
    render(<SubAgentsSection taskId={TASK} load={load} />);
    const button = await screen.findByRole('button', { name: '1 sub-agent · 1 running' });
    expect(button.tagName).toBe('BUTTON');
    expect(button).toHaveAttribute('type', 'button');
    button.focus();
    expect(button).toHaveFocus();
    press(button, 'Enter');
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(document.getElementById(button.getAttribute('aria-controls') ?? '')).toContainElement(
      screen.getByText('alpha'),
    );
    press(button, ' ');
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('alpha')).not.toBeInTheDocument();
    expect(document.getElementById(button.getAttribute('aria-controls') ?? '')).not.toBeVisible();
  });

  it('renders nothing for a task that turns out to have no sub-agents', async () => {
    const load = jest.fn().mockResolvedValue({ sub_agents: [] });
    const { container } = render(<SubAgentsSection taskId={TASK} load={load} />);
    await waitFor(() => expect(container).toBeEmptyDOMElement());
    expect(screen.queryByText('No sub-agents were created.')).not.toBeInTheDocument();
  });

  it('shows an error and retries', async () => {
    const load = jest
      .fn()
      .mockRejectedValueOnce(new Error('x'))
      .mockResolvedValueOnce({ sub_agents: [sub('V', 'alpha')] });
    render(<SubAgentsSection taskId={TASK} load={load} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load sub-agents.');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: '1 sub-agent · 1 running' })).toBeVisible();
  });

  it('says when the server listed only the first ones', async () => {
    const load = jest.fn().mockResolvedValue({ sub_agents: [sub('V', 'alpha')], truncated: true });
    render(<SubAgentsSection taskId={TASK} load={load} />);
    fireEvent.click(await screen.findByRole('button', { name: /sub-agent/ }));
    expect(screen.getByText('Only the first 1 sub-agents are shown.')).toBeInTheDocument();
  });

  it('uses the provided loader and renders nothing without one', async () => {
    const load = jest.fn().mockResolvedValue({ sub_agents: [sub('V', 'alpha')] });
    const { unmount } = render(
      <SubAgentsProvider value={load}>
        <SubAgentsSection taskId={TASK} />
      </SubAgentsProvider>,
    );
    await screen.findByRole('button', { name: /sub-agent/ });
    expect(load).toHaveBeenCalledWith(TASK);
    unmount();
    const bare = render(<SubAgentsSection taskId={TASK} />);
    expect(bare.container).toBeEmptyDOMElement();
  });

  describe('reloading', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    const settle = () => act(async () => undefined);
    const advance = (ms: number) => act(async () => void jest.advanceTimersByTime(ms));

    it('reloads once for a burst of changes, keeps the list open, and never polls', async () => {
      const load = jest
        .fn()
        .mockResolvedValueOnce({ sub_agents: [sub('V', 'alpha')] })
        .mockResolvedValue({ sub_agents: [sub('V', 'alpha', { status: 'completed' })] });
      const view = render(<SubAgentsSection taskId={TASK} load={load} signal={1} />);
      await settle();
      fireEvent.click(toggle());
      expect(load).toHaveBeenCalledTimes(1);
      // No change, no request: there is no timer to fire.
      expect(jest.getTimerCount()).toBe(0);
      await advance(SUB_AGENTS_REFRESH_MS * 60);
      expect(load).toHaveBeenCalledTimes(1);
      [2, 3, 4].forEach((signal) =>
        view.rerender(<SubAgentsSection taskId={TASK} load={load} signal={signal} />),
      );
      await advance(SUB_AGENTS_REFRESH_MS - 1);
      expect(load).toHaveBeenCalledTimes(1);
      await advance(1);
      expect(load).toHaveBeenCalledTimes(2);
      expect(screen.getByRole('button', { name: '1 sub-agent' })).toHaveAttribute(
        'aria-expanded',
        'true',
      );
      expect(screen.getByText('Done')).toBeInTheDocument();
      expect(jest.getTimerCount()).toBe(0);
    });

    it('keeps the list when a reload fails', async () => {
      const load = jest
        .fn()
        .mockResolvedValueOnce({ sub_agents: [sub('V', 'alpha')] })
        .mockRejectedValue(new Error('offline'));
      const view = render(<SubAgentsSection taskId={TASK} load={load} signal={1} />);
      await settle();
      view.rerender(<SubAgentsSection taskId={TASK} load={load} signal={2} />);
      await advance(SUB_AGENTS_REFRESH_MS);
      expect(load).toHaveBeenCalledTimes(2);
      expect(screen.getByRole('button', { name: '1 sub-agent · 1 running' })).toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('answers thirty changes inside five seconds with a single reload at their end', async () => {
      const changes = 30;
      const within5s = 5000;
      const step = 150;
      const load = jest.fn().mockResolvedValue({ sub_agents: [sub('V', 'alpha')] });
      const view = render(<SubAgentsSection taskId={TASK} load={load} signal={0} />);
      await settle();
      for (let signal = 1; signal <= changes; signal += 1) {
        view.rerender(<SubAgentsSection taskId={TASK} load={load} signal={signal} />);
        await advance(step);
      }
      expect(load).toHaveBeenCalledTimes(1);
      await advance(within5s - step * changes);
      // The last change of the window is answered too: one reload at its end.
      expect(load).toHaveBeenCalledTimes(2);
      expect(jest.getTimerCount()).toBe(0);
    });
  });

  describe('after the task ended', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    const settle = () => act(async () => undefined);
    const advance = (ms: number) => act(async () => void jest.advanceTimersByTime(ms));
    const [first = 0] = SUB_AGENTS_SETTLE_DELAYS_MS;
    const all = SUB_AGENTS_SETTLE_DELAYS_MS.reduce((sum, ms) => sum + ms, 0);
    const running = { sub_agents: [sub('V', 'alpha')] };
    const cancelled = { sub_agents: [sub('V', 'alpha', { status: 'cancelled' })] };

    it('reloads a list that still shows one running, and stops once none is', async () => {
      const load = jest.fn().mockResolvedValueOnce(running).mockResolvedValue(cancelled);
      render(<SubAgentsSection taskId={TASK} load={load} ended />);
      await settle();
      expect(screen.getByRole('button', { name: '1 sub-agent · 1 running' })).toBeInTheDocument();
      await advance(first - 1);
      expect(load).toHaveBeenCalledTimes(1);
      await advance(1);
      expect(load).toHaveBeenCalledTimes(2);
      expect(screen.getByRole('button', { name: '1 sub-agent' })).toBeInTheDocument();
      expect(jest.getTimerCount()).toBe(0);
      await advance(all);
      expect(load).toHaveBeenCalledTimes(2);
    });

    it('gives up after the last delay when one stays running', async () => {
      const load = jest.fn().mockResolvedValue(running);
      render(<SubAgentsSection taskId={TASK} load={load} ended />);
      await settle();
      for (const delay of SUB_AGENTS_SETTLE_DELAYS_MS) await advance(delay);
      expect(load).toHaveBeenCalledTimes(1 + SUB_AGENTS_SETTLE_DELAYS_MS.length);
      expect(jest.getTimerCount()).toBe(0);
      await advance(all);
      expect(load).toHaveBeenCalledTimes(1 + SUB_AGENTS_SETTLE_DELAYS_MS.length);
    });

    it('keeps going when a reload fails and the list shown still has one running', async () => {
      const load = jest
        .fn()
        .mockResolvedValueOnce(running)
        .mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValue(cancelled);
      render(<SubAgentsSection taskId={TASK} load={load} ended />);
      await settle();
      await advance(first);
      expect(screen.getByRole('button', { name: '1 sub-agent · 1 running' })).toBeInTheDocument();
      await advance(all);
      expect(load).toHaveBeenCalledTimes(3);
      expect(screen.getByRole('button', { name: '1 sub-agent' })).toBeInTheDocument();
    });

    it('leaves no timer behind when it goes away', async () => {
      const load = jest.fn().mockResolvedValue(running);
      const view = render(<SubAgentsSection taskId={TASK} load={load} ended />);
      await settle();
      expect(jest.getTimerCount()).toBe(1);
      view.unmount();
      expect(jest.getTimerCount()).toBe(0);
      await advance(all);
      expect(load).toHaveBeenCalledTimes(1);
    });

    it('loads the list of a task that ended long ago exactly once', async () => {
      const load = jest.fn().mockResolvedValue(cancelled);
      render(<SubAgentsSection taskId={TASK} load={load} ended />);
      await settle();
      expect(jest.getTimerCount()).toBe(0);
      await advance(all);
      expect(load).toHaveBeenCalledTimes(1);
    });

    it('does not reload the running list of a task that still works', async () => {
      const load = jest.fn().mockResolvedValue(running);
      render(<SubAgentsSection taskId={TASK} load={load} ended={false} />);
      await settle();
      expect(jest.getTimerCount()).toBe(0);
      await advance(all);
      expect(load).toHaveBeenCalledTimes(1);
    });
  });
});
