import { screen, waitFor } from '@testing-library/react';
import type { Agent } from './api';
import { rememberPendingApproval } from './deepLink';
import { baseAppApi, makeAuth, renderApp } from './test/appHarness';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active' };
const BOLT: Agent = { id: 'A2', handle: 'bolt', status: 'active' };
const ID = '01HZX3Y5N8Q2R4T6V8W0A1B2C3';
const approval = {
  id: ID,
  taskId: 'T1',
  agentId: 'A2',
  threadId: 'TH9',
  action: { toolRef: 'pay', destination: 'bank', arguments: {} },
  riskClass: 'spend',
  actionHash: 'h',
  status: 'pending',
  expiresAt: '2030-01-01T00:00:00Z',
  decidedAt: null,
};

const ME = { userId: 'U', username: 's', defaultAgentId: null, modelProvidersReady: null };

function makeApi(approvals: unknown[]) {
  return baseAppApi({
    getMe: jest.fn().mockResolvedValue(ME),
    listAgents: jest.fn().mockResolvedValue({ agents: [ATLAS, BOLT], nextPageToken: null }),
    setAgentModel: jest.fn(),
    getAgent: jest.fn(),
    postMessage: jest.fn(),
    listApprovals: jest.fn().mockResolvedValue({ approvals, nextAfter: null }),
    decideApproval: jest.fn(),
  });
}

function open(api: ReturnType<typeof makeApi>, search: string) {
  window.history.replaceState({}, '', `/${search}`);
  renderApp({ api });
}

afterEach(() => {
  window.history.replaceState({}, '', '/');
  window.sessionStorage.clear();
});

describe('approval deep link across sign-in', () => {
  it('stores only a valid id before sign-in and restores it afterwards', async () => {
    window.history.replaceState({}, '', `/?approval=${ID}&other=1`);
    rememberPendingApproval();
    expect(window.sessionStorage.length).toBe(1);
    expect(window.sessionStorage.getItem('magnet.pendingApproval')).toBe(ID);
    window.history.replaceState({}, '', '/');
    open(makeApi([approval]), '');
    await screen.findByLabelText('Conversation with @bolt');
    await waitFor(() => expect(document.getElementById(`approval-${ID}`)).toHaveFocus());
    expect(window.sessionStorage.getItem('magnet.pendingApproval')).toBeNull();
  });

  it('remembers the pending approval before the automatic sign-in', async () => {
    window.history.replaceState({}, '', `/?approval=${ID}`);
    let stored: string | null = null;
    const signIn = jest.fn(async () => {
      stored = window.sessionStorage.getItem('magnet.pendingApproval');
    });
    renderApp({ api: makeApi([]), auth: { ...makeAuth(null), signIn } });
    await screen.findByText('Redirecting to sign-in…');
    expect(signIn).toHaveBeenCalledTimes(1);
    expect(stored).toBe(ID);
  });

  it('does not store a malformed id', () => {
    window.history.replaceState({}, '', '/?approval=nope');
    rememberPendingApproval();
    expect(window.sessionStorage.length).toBe(0);
  });
});

describe('approval deep link', () => {
  it('opens the approval thread, focuses its card and clears the parameter', async () => {
    open(makeApi([approval]), `?approval=${ID}&keep=1`);
    await screen.findByLabelText('Conversation with @bolt');
    await waitFor(() => expect(document.getElementById(`approval-${ID}`)).toHaveFocus());
    expect(window.location.search).toBe('?keep=1');
  });

  it('shows a status notice when the approval is unknown or already decided', async () => {
    open(makeApi([]), `?approval=${ID}`);
    expect(await screen.findByText(/not found or has already been decided/)).toBeInTheDocument();
    expect(screen.getByText(/not found or has already been decided/)).toHaveAttribute(
      'role',
      'status',
    );
    expect(window.location.search).toBe('');
  });

  it('shows the notice for a malformed id', async () => {
    open(makeApi([]), '?approval=nope');
    expect(await screen.findByText(/not found or has already been decided/)).toBeInTheDocument();
    expect(window.location.search).toBe('');
  });
});
