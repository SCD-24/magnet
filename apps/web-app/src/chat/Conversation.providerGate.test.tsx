import { fireEvent, render, screen } from '@testing-library/react';
import type { Agent, Api } from '../api';
import { ProviderGateProvider } from '../onboarding/providerGate';
import { Conversation } from './Conversation';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active' };
const THREAD = 'T-GATE';
const REASON = 'Connect a model provider to send messages.';
const hi = {
  id: 'H0',
  type: 'message.received',
  payload: { threadId: THREAD, text: 'hi', targetAgentId: 'A1' },
};

function setup(history: unknown[], gated: boolean) {
  const onConnect = jest.fn();
  const api = {
    getLatestThreadEvents: jest
      .fn()
      .mockResolvedValue({ events: history, prevBefore: null, openTasks: [] }),
    listAgentThreads: jest.fn().mockResolvedValue({ threads: [] }),
    listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
    postMessage: jest.fn().mockResolvedValue(undefined),
  } as unknown as Api;
  const conversation = (
    <Conversation
      agent={ATLAS}
      agents={[ATLAS]}
      api={api}
      stream={() => () => undefined}
      newId={() => 'NEW'}
      stepUp={jest.fn()}
      onUnauthorized={jest.fn()}
      onOpenAgentChat={jest.fn()}
      reopen={{ threadId: THREAD, messageId: 'none' }}
    />
  );
  render(
    gated ? (
      <ProviderGateProvider value={{ onConnect }}>{conversation}</ProviderGateProvider>
    ) : (
      conversation
    ),
  );
  return { onConnect };
}

describe('Conversation while no model provider is connected', () => {
  it('replaces the empty state with the setup card and locks the composer', async () => {
    const { onConnect } = setup([], true);
    const card = await screen.findByRole('region', { name: 'Connect a model provider' });
    expect(card).toBeVisible();
    expect(screen.queryByRole('region', { name: 'Empty conversation' })).toBeNull();
    const box = screen.getByRole('textbox', { name: 'Message' });
    expect(box).toBeDisabled();
    expect(box).toHaveAttribute('placeholder', REASON);
    fireEvent.click(screen.getByRole('button', { name: 'Connect a model provider' }));
    expect(onConnect).toHaveBeenCalledTimes(1);
  });

  it('keeps history and shows the notice above the composer', async () => {
    setup([hi], true);
    expect(await screen.findByText('hi')).toBeVisible();
    expect(screen.queryByRole('region', { name: 'Connect a model provider' })).toBeNull();
    expect(screen.getByText(REASON)).toBeVisible();
    expect(screen.getByRole('textbox', { name: 'Message' })).toBeDisabled();
  });

  it('renders as before without the provider', async () => {
    setup([], false);
    expect(await screen.findByRole('region', { name: 'Empty conversation' })).toBeVisible();
    expect(screen.queryByRole('region', { name: 'Connect a model provider' })).toBeNull();
    expect(screen.getByRole('textbox', { name: 'Message' })).toBeEnabled();
  });
});
