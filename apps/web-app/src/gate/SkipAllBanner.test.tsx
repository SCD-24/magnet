import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { Thread } from '../chat/Thread';
import { SettingsOpenerProvider } from '../settingsOpener';
import type { GateMode } from '../gateApi';
import { AGENT, fakeGate, OTHER_AGENT, withGate } from './gateTestKit';

async function show(mode: GateMode, skipAll: boolean, open = jest.fn()) {
  render(
    <SettingsOpenerProvider value={open}>
      {withGate(fakeGate(mode, skipAll), <Thread turns={[]} agents={[]} />)}
    </SettingsOpenerProvider>,
  );
  await act(async () => undefined);
  return open;
}

const banner = () => screen.queryByRole('region', { name: 'Skip all approvals is on' });

describe('the skip-all banner', () => {
  it('shows in a chat while on, under enforce, outside the scrolling list', async () => {
    await show('enforce', true);
    expect(banner()).toHaveTextContent('Skip all approvals is on. Agents act without asking.');
    expect(screen.getByRole('region', { name: 'Chat history' })).not.toContainElement(banner());
  });

  it('links to the setting, by keyboard too', async () => {
    const open = await show('enforce', true);
    const link = screen.getByRole('link', { name: 'Change this setting' });
    expect(link).toHaveAttribute('href', '/settings#skip-all');
    fireEvent.click(link);
    expect(open).toHaveBeenCalledWith({ tab: 'account', row: 'skip-all' });
  });

  it.each<[GateMode, boolean]>([
    ['enforce', false],
    ['shadow', true],
    ['off', true],
  ])('is absent in %s with skip-all %s', async (mode, skipAll) => {
    await show(mode, skipAll);
    expect(banner()).toBeNull();
  });
});

describe('the agent skip-all banner', () => {
  const ada = { id: AGENT, handle: 'ada' };
  const agentBanner = () => screen.queryByRole('region', { name: 'This agent skips approvals' });

  async function showAgent(mode: GateMode, skipAllAgentIds: string[], replyAgent = ada) {
    render(
      withGate(
        fakeGate(mode, false, [], skipAllAgentIds),
        <Thread turns={[]} agents={[]} replyAgent={replyAgent} />,
      ),
    );
    await act(async () => undefined);
  }

  it('shows in the agent own chat, outside the scrolling list, without the user banner', async () => {
    await showAgent('enforce', [AGENT]);
    expect(agentBanner()).toHaveTextContent('This agent skips all approvals.');
    expect(screen.getByRole('region', { name: 'Chat history' })).not.toContainElement(
      agentBanner(),
    );
    expect(banner()).toBeNull();
  });

  it('is absent in the chat of another agent', async () => {
    await showAgent('enforce', [AGENT], { id: OTHER_AGENT, handle: 'bob' });
    expect(agentBanner()).toBeNull();
  });

  it.each<GateMode>(['shadow', 'off'])('is absent in %s', async (mode) => {
    await showAgent(mode, [AGENT]);
    expect(agentBanner()).toBeNull();
  });
});

describe('dismissing the skip-all banners', () => {
  const ada = { id: AGENT, handle: 'ada' };
  const bob = { id: OTHER_AGENT, handle: 'bob' };
  const agentBanner = () => screen.queryByRole('region', { name: 'This agent skips approvals' });
  const dismissButton = (region: HTMLElement | null) =>
    within(region as HTMLElement).getByRole('button', { name: 'Dismiss' });
  const tree = (gate: ReturnType<typeof fakeGate>, replyAgent = ada) =>
    withGate(gate, <Thread turns={[]} agents={[]} replyAgent={replyAgent} />);
  const on = () => fakeGate('enforce', true, [], [AGENT, OTHER_AGENT]);
  const off = () => fakeGate('enforce', false, [], []);
  const settle = () => act(async () => undefined);

  beforeEach(() => localStorage.clear());
  afterEach(() => jest.restoreAllMocks());

  it('gives both banners a Dismiss button', async () => {
    render(tree(on()));
    await settle();
    expect(dismissButton(banner())).toBeInTheDocument();
    expect(dismissButton(agentBanner())).toBeInTheDocument();
  });

  it('hides a dismissed banner, on re-render and on a full remount', async () => {
    const gate = on();
    const view = render(tree(gate));
    await settle();
    fireEvent.click(dismissButton(banner()));
    expect(banner()).toBeNull();
    expect(agentBanner()).not.toBeNull();
    view.rerender(tree(gate));
    await settle();
    expect(banner()).toBeNull();
    view.unmount();
    render(tree(on()));
    await settle();
    expect(banner()).toBeNull();
    expect(agentBanner()).not.toBeNull();
  });

  it('shows again once the switch went off and on', async () => {
    const view = render(tree(on()));
    await settle();
    fireEvent.click(dismissButton(banner()));
    fireEvent.click(dismissButton(agentBanner()));
    view.rerender(tree(off()));
    await settle();
    view.rerender(tree(on()));
    await settle();
    expect(banner()).not.toBeNull();
    expect(agentBanner()).not.toBeNull();
  });

  it('keeps the dismissal when the status is not loaded yet or the read failed', async () => {
    const first = render(tree(on()));
    await settle();
    fireEvent.click(dismissButton(banner()));
    first.unmount();
    const broken = fakeGate('enforce');
    broken.status.mockRejectedValue(new Error('down'));
    const view = render(tree(broken));
    await settle();
    view.rerender(tree(on()));
    await settle();
    expect(banner()).toBeNull();
  });

  it('dismisses per agent, and apart from the account banner', async () => {
    const view = render(tree(on()));
    await settle();
    fireEvent.click(dismissButton(agentBanner()));
    expect(agentBanner()).toBeNull();
    expect(banner()).not.toBeNull();
    view.rerender(tree(on(), bob));
    await settle();
    expect(agentBanner()).not.toBeNull();
    fireEvent.click(dismissButton(banner()));
    view.rerender(tree(on(), ada));
    await settle();
    expect(agentBanner()).toBeNull();
  });

  it.each(['getItem', 'setItem', 'removeItem'] as const)(
    'still renders and dismisses for this mount when %s throws',
    async (method) => {
      jest.spyOn(Storage.prototype, method).mockImplementation(() => {
        throw new Error('blocked');
      });
      const view = render(tree(on()));
      await settle();
      expect(banner()).not.toBeNull();
      fireEvent.click(dismissButton(banner()));
      expect(banner()).toBeNull();
      view.rerender(tree(off()));
      await settle();
      expect(banner()).toBeNull();
    },
  );
});
