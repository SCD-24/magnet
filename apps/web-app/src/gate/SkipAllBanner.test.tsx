import { act, fireEvent, render, screen } from '@testing-library/react';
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
    expect(banner()).toHaveTextContent(/approvals are skipped/i);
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
    expect(agentBanner()).toHaveTextContent(
      'This agent skips approvals, including after reading outside content',
    );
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
