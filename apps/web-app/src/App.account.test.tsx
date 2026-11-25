import { fireEvent, screen, within } from '@testing-library/react';
import type { Agent } from './api';
import { makeApi } from './test/appApi-harness';
import { makeAuth, renderApp } from './test/appHarness';
import { findComposer } from './test/composer';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active' };
const BOLT: Agent = { id: 'A2', handle: 'bolt', status: 'active' };

async function typeAndEnter(text: string): Promise<HTMLElement> {
  const box = await findComposer();
  fireEvent.change(box, { target: { value: text } });
  fireEvent.keyDown(box, { key: 'Enter' });
  return box;
}

describe('App account menu and step-up resume', () => {
  it('reopens the step-up thread and marks its approval verified', async () => {
    const api = makeApi([ATLAS]);
    const approval = {
      id: 'AP1',
      agentId: 'A1',
      actionHash: 'h',
      riskClass: 'spend',
      expiresAt: '2030-01-01T00:00:00Z',
      action: { toolRef: 'pay', destination: 'bank', arguments: { amount: 5 } },
    };
    api.listApprovals.mockResolvedValue({ approvals: [approval], nextAfter: null });
    api.getLatestThreadEvents.mockResolvedValue({
      events: [{ id: 'R1', type: 'agent.reply', payload: { threadId: 'TH9', text: 'old reply' } }],
      prevBefore: null,
      openTasks: [],
    });
    renderApp({ api, resume: { approvalId: 'AP1', threadId: 'TH9' } });
    expect(await screen.findByText('Verified. You can approve now.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled();
    expect(await screen.findByText('old reply')).toBeInTheDocument();
    expect(api.listApprovals).toHaveBeenCalledWith(expect.objectContaining({ threadId: 'TH9' }));
    expect(api.getLatestThreadEvents).toHaveBeenCalledWith('TH9');
  });

  it('reopens the step-up thread with the approval agent, not the default', async () => {
    const api = makeApi([ATLAS, BOLT]);
    renderApp({ api, resume: { approvalId: 'AP1', threadId: 'TH9', agentId: 'A2' } });
    expect(await screen.findByLabelText('Conversation with @bolt')).toBeInTheDocument();
    expect(screen.queryByLabelText('Conversation with @atlas')).not.toBeInTheDocument();
  });

  it('opens the Account settings page from the account menu, keeping the chat', async () => {
    renderApp({ api: makeApi([ATLAS]) });
    await typeAndEnter('keep me');
    fireEvent.click(screen.getByRole('button', { name: /Account menu for sam$/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Settings' }));
    const nav = await screen.findByRole('navigation', { name: 'Settings' });
    expect(await screen.findByRole('heading', { name: 'Account', level: 1 })).toBeVisible();
    expect(within(nav).getByRole('link', { name: 'Account' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(window.location.pathname).toBe('/settings/account');
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(within(nav).getByRole('link', { name: '← Chat' }));
    expect(screen.queryByRole('heading', { name: 'Account', level: 1 })).toBeNull();
    expect(window.location.pathname).toBe('/');
    expect(screen.getByText('keep me')).toBeVisible();
  });

  it('signs out from the account menu', async () => {
    const auth = renderApp({ api: makeApi([ATLAS]), auth: makeAuth() });
    fireEvent.click(await screen.findByRole('button', { name: /Account menu for sam$/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }));
    expect(auth.signOut).toHaveBeenCalled();
  });

  it('shows the account button when there are no agents', async () => {
    renderApp({ api: makeApi([]) });
    await screen.findByRole('region', { name: 'Welcome to Magnet' });
    expect(screen.getByRole('button', { name: /Account menu for sam$/ })).toBeInTheDocument();
  });

  it('reopens settings with the code after a link step-up', async () => {
    const resume = {
      approvalId: '',
      threadId: '',
      returnTo: 'settings' as const,
      linkCode: 'ABCD2345',
    };
    renderApp({ api: makeApi([ATLAS]), resume });
    expect(await screen.findByLabelText('Link code')).toHaveValue('ABCD2345');
    expect(window.location.pathname).toBe('/settings/account');
  });
});
