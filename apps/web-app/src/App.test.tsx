import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from './App';
import { ApiError, type Agent, type ApiEvent } from './api';
import type { StepUpState } from './auth';
import type { StreamHandlers } from './stream';
import { findComposer } from './test/composer';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active' };
const FAILED = 'Something went wrong and @atlas stopped.';
const BOLT: Agent = { id: 'A2', handle: 'bolt', status: 'active' };

let handlers: StreamHandlers;
let counter = 0;

function makeApi(agents: Agent[], defaultAgentId: string | null = null) {
  return {
    getMe: jest.fn().mockResolvedValue({ userId: 'U', username: 'sam', defaultAgentId }),
    listAgents: jest.fn().mockResolvedValue({ agents, nextPageToken: null }),
    getThreadEvents: jest.fn(),
    listAgentThreads: jest.fn().mockResolvedValue({ threads: [] }),
    postMessage: jest.fn().mockResolvedValue({ eventId: 'E0' }),
    listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
    decideApproval: jest.fn(),
    listChannelIdentities: jest.fn().mockResolvedValue({ identities: [], nextPageToken: '' }),
    listModelProviders: jest.fn().mockResolvedValue({ providers: [] }),
    putProviderApiKey: jest.fn(),
    startProviderSubscription: jest.fn(),
    completeProviderSubscription: jest.fn(),
    disconnectProvider: jest.fn(),
    previewChannelLink: jest.fn(),
    confirmChannelLink: jest.fn(),
    unlinkChannelIdentity: jest.fn(),
    setDefaultChannelIdentity: jest.fn(),
    listModels: jest.fn().mockResolvedValue({ models: [] }),
    setAgentModel: jest.fn(),
    getAgent: jest.fn(),
    listAllRoutines: jest.fn().mockResolvedValue([]),
    listRoutines: jest.fn(),
    setRoutineEnabled: jest.fn(),
    createRoutine: jest.fn(),
    updateRoutine: jest.fn(),
    deleteRoutine: jest.fn(),
    listRoutineRuns: jest.fn(),
    getNotificationPrefs: jest.fn().mockResolvedValue({
      ...{ quietStartMin: null, quietEndMin: null },
      ...{ timezone: 'UTC', batchWindowSecs: 300 },
    }),
    putNotificationPrefs: jest.fn(),
    createAgent: jest.fn(),
    listRooms: jest.fn().mockResolvedValue({ rooms: [], nextPageToken: '' }),
    getRoom: jest.fn(),
    createRoom: jest.fn(),
    updateRoom: jest.fn(),
    putRoomMember: jest.fn(),
    removeRoomMember: jest.fn(),
    deleteRoom: jest.fn(),
    deleteAgentPermanently: jest.fn(),
    bootstrapAgent: jest.fn(),
    getAgentDetail: jest.fn().mockResolvedValue({ effective_model: null }),
    getAgentUsage: jest.fn().mockResolvedValue({ totals: { calls: 0 }, by_model: [] }),
    updateAgentProfile: jest.fn(),
    archiveAgent: jest.fn(),
    unarchiveAgent: jest.fn(),
  };
}

function makeAuth(token: string | null) {
  return {
    load: jest.fn().mockResolvedValue(token),
    getToken: () => token,
    signIn: jest.fn().mockResolvedValue(undefined),
    signOut: jest.fn().mockResolvedValue(undefined),
    completeSignIn: jest.fn(),
    stepUp: jest.fn().mockResolvedValue(undefined),
    onChange: jest.fn(() => () => undefined),
  };
}

function renderApp(
  api: ReturnType<typeof makeApi>,
  auth = makeAuth('tok'),
  signInError?: string,
  resume?: StepUpState,
) {
  const stream = jest.fn((h: StreamHandlers) => {
    handlers = h;
    return () => undefined;
  });
  const newId = () => `ID${(counter += 1)}`;
  render(
    <App
      auth={auth}
      api={api}
      stream={stream}
      newId={newId}
      signInError={signInError}
      resume={resume}
    />,
  );
  return { auth, stream };
}

function emit(event: ApiEvent): void {
  act(() => handlers.onEvent(event));
}

async function sendAndGetThread(api: ReturnType<typeof makeApi>): Promise<string> {
  renderApp(api);
  await typeAndEnter('first');
  return api.postMessage.mock.calls[0][0].threadId;
}

async function typeAndEnter(text: string): Promise<HTMLElement> {
  const box = await findComposer();
  fireEvent.change(box, { target: { value: text } });
  fireEvent.keyDown(box, { key: 'Enter' });
  return box;
}

const SIGN_IN_PROMPT = 'Sign in to talk to your agents';

describe('App', () => {
  it('shows the callback failure message on the sign-in prompt', async () => {
    renderApp(makeApi([]), makeAuth(null), 'Sign-in failed. Try again.');
    expect(await screen.findByRole('alert')).toHaveTextContent('Sign-in failed. Try again.');
    expect(screen.getByText(SIGN_IN_PROMPT)).toBeInTheDocument();
  });

  it('returns to the sign-in prompt when sending gets a 401', async () => {
    const api = makeApi([ATLAS]);
    api.postMessage.mockRejectedValueOnce(new ApiError(401, 'unauthorized'));
    renderApp(api);
    await typeAndEnter('hi');
    expect(await screen.findByText(SIGN_IN_PROMPT)).toBeInTheDocument();
  });

  it('returns to the sign-in prompt when the stream reports auth failure', async () => {
    renderApp(makeApi([ATLAS]));
    await findComposer();
    // The chat subscribes after its thread lookup settles (the rail stream registers first): retry.
    await waitFor(() => {
      act(() => handlers.onAuthError());
      expect(screen.getByText(SIGN_IN_PROMPT)).toBeInTheDocument();
    });
  });

  it('catches up missed events for the thread after a reconnect', async () => {
    const api = makeApi([ATLAS]);
    await sendAndGetThread(api);
    const { threadId } = api.postMessage.mock.calls[0][0];
    emit({ id: 'C1', type: 'task.created', payload: { taskId: 'T1', threadId } });
    emit({ id: 'Z9', type: 'agent.reply', payload: { threadId: 'other', text: 'stray' } });
    const reply = { taskId: 'T1', threadId, agentId: 'A1', text: 'late reply' };
    api.getThreadEvents
      .mockResolvedValueOnce({ events: [], nextAfter: 'P1' })
      .mockResolvedValueOnce({
        events: [{ id: 'R1', type: 'agent.reply', payload: reply }],
        nextAfter: null,
      });
    await act(async () => handlers.onReconnect());
    expect(api.getThreadEvents).toHaveBeenNthCalledWith(1, threadId, { after: undefined });
    expect(api.getThreadEvents).toHaveBeenNthCalledWith(2, threadId, { after: 'P1' });
    expect(await screen.findByText('late reply')).toBeInTheDocument();
  });

  it('catches up a task.failed with its threadId and stops working', async () => {
    const api = makeApi([ATLAS]);
    const threadId = await sendAndGetThread(api);
    emit({ id: 'C1', type: 'task.created', payload: { taskId: 'T1', threadId } });
    const failed = { taskId: 'T1', threadId, error: 'lost' };
    api.getThreadEvents.mockResolvedValueOnce({
      events: [{ id: 'F1', type: 'task.failed', payload: failed }],
      nextAfter: null,
    });
    await act(async () => handlers.onReconnect());
    expect(await screen.findByRole('group', { name: FAILED })).toBeInTheDocument();
    expect(screen.queryByText(/lost/)).not.toBeInTheDocument();
    expect(screen.queryByText('@atlas is working…')).not.toBeInTheDocument();
  });

  it('keeps working until both sends made before the first task.created close', async () => {
    const api = makeApi([ATLAS]);
    const threadId = await sendAndGetThread(api);
    await act(async () => undefined);
    await typeAndEnter('second');
    await act(async () => undefined);
    emit({ id: 'C1', type: 'task.created', payload: { taskId: 'T1', threadId } });
    const first = { taskId: 'T1', threadId, agentId: 'A1', text: 'one' };
    emit({ id: 'R1', type: 'agent.reply', payload: first });
    expect(screen.getByText('@atlas is working…')).toBeInTheDocument();
    emit({ id: 'C2', type: 'task.created', payload: { taskId: 'T2', threadId } });
    const second = { taskId: 'T2', threadId, agentId: 'A1', text: 'two' };
    emit({ id: 'R2', type: 'agent.reply', payload: second });
    expect(screen.queryByText('@atlas is working…')).not.toBeInTheDocument();
  });

  it('shows a failure that arrived before its task.created', async () => {
    const api = makeApi([ATLAS]);
    const threadId = await sendAndGetThread(api);
    emit({ id: 'F1', type: 'task.failed', payload: { taskId: 'T1', error: 'boom' } });
    expect(screen.queryByRole('group', { name: FAILED })).not.toBeInTheDocument();
    emit({ id: 'C1', type: 'task.created', payload: { taskId: 'T1', threadId } });
    expect(screen.getByRole('group', { name: FAILED })).toBeInTheDocument();
    expect(screen.queryByText(/boom/)).not.toBeInTheDocument();
    expect(screen.queryByText('@atlas is working…')).not.toBeInTheDocument();
  });

  it('keeps working when an older task fails while a newer one is pending', async () => {
    const api = makeApi([ATLAS]);
    const threadId = await sendAndGetThread(api);
    emit({ id: 'C1', type: 'task.created', payload: { taskId: 'T1', threadId } });
    await act(async () => undefined);
    await typeAndEnter('second');
    emit({ id: 'C2', type: 'task.created', payload: { taskId: 'T2', threadId } });
    emit({ id: 'F1', type: 'task.failed', payload: { taskId: 'T1', error: 'old' } });
    expect(screen.getByText('@atlas is working…')).toBeInTheDocument();
    expect(screen.getByRole('group', { name: FAILED })).toBeInTheDocument();
    const reply = { taskId: 'T2', threadId, agentId: 'A1', text: 'done' };
    emit({ id: 'R2', type: 'agent.reply', payload: reply });
    expect(screen.queryByText('@atlas is working…')).not.toBeInTheDocument();
  });
  it('shows the wordmark first in the rail and renders no app header', async () => {
    renderApp(makeApi([ATLAS]));
    await findComposer();
    const heading = screen.getByRole('heading', { level: 1 });
    expect(within(heading).getByRole('img', { name: 'magnet' })).toBeInTheDocument();
    const rail = screen.getByRole('navigation', { name: 'Agents' });
    expect(rail.firstElementChild).toBe(heading);
    expect(document.querySelector('.app-header')).toBeNull();
    expect(screen.queryByText('Magnet Agent Console')).toBeNull();
  });

  it('redirects to sign-in automatically when there is no session', async () => {
    const { auth } = renderApp(makeApi([]), makeAuth(null));
    expect(await screen.findByText('Redirecting to sign-in…')).toHaveAttribute('role', 'status');
    expect(auth.signIn).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(SIGN_IN_PROMPT)).toBeNull();
  });

  it('welcomes a new account and opens the New agent modal from the button', async () => {
    const api = makeApi([]);
    renderApp(api);
    expect(await screen.findByRole('region', { name: 'Welcome to Magnet' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Create your first agent' }));
    expect(await screen.findByRole('dialog', { name: 'New agent' })).toBeVisible();
    expect(api.getMe).toHaveBeenCalledTimes(1);
  });

  it('does not steal focus when the account already has an agent', async () => {
    renderApp(makeApi([ATLAS]));
    expect(await screen.findByLabelText('Message')).not.toHaveFocus();
  });

  it('lists the default agent first and marks the selection', async () => {
    renderApp(makeApi([ATLAS, BOLT], 'A2'));
    await findComposer();
    const nav = screen.getByRole('navigation', { name: 'Agents' });
    const buttons = nav.querySelectorAll('.rail-item');
    expect(buttons[0]).toHaveTextContent('@bolt');
    expect(buttons[0]).toHaveAttribute('aria-current', 'true');
    expect(buttons[1]).not.toHaveAttribute('aria-current');
  });

  it('sends optimistically on Enter and renders the streamed reply once', async () => {
    const api = makeApi([ATLAS]);
    renderApp(api);
    await typeAndEnter('hello there');
    expect(screen.getByText('hello there')).toBeInTheDocument();
    expect(screen.getByText('@atlas is working…')).toBeInTheDocument();
    const body = api.postMessage.mock.calls[0][0];
    expect(body).toMatchObject({ text: 'hello there', targetAgentId: 'A1' });
    const reply = {
      id: 'R1',
      type: 'agent.reply',
      payload: { taskId: 'T1', threadId: body.threadId, agentId: 'A1', text: 'hi human' },
    };
    emit({ id: 'C0', type: 'task.created', payload: { taskId: 'T1', threadId: body.threadId } });
    emit(reply);
    emit(reply);
    expect(screen.getAllByText('hi human')).toHaveLength(1);
    expect(screen.queryByText('@atlas is working…')).not.toBeInTheDocument();
  });

  it('does not send on Shift+Enter or for other threads', async () => {
    const api = makeApi([ATLAS]);
    renderApp(api);
    const box = await findComposer();
    fireEvent.change(box, { target: { value: 'draft' } });
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true });
    expect(api.postMessage).not.toHaveBeenCalled();
    emit({ id: 'R9', type: 'agent.reply', payload: { threadId: 'other', text: 'stray' } });
    expect(screen.queryByText('stray')).not.toBeInTheDocument();
  });

  it('shows a failure card, not the raw reason, when the task fails', async () => {
    const api = makeApi([ATLAS]);
    renderApp(api);
    await typeAndEnter('do it');
    const { threadId } = api.postMessage.mock.calls[0][0];
    const created = { taskId: 'T1', threadId, ownerAgentId: 'A1' };
    emit({ id: 'C1', type: 'task.created', payload: created });
    const failure = { taskId: 'T1', error: 'model unavailable' };
    emit({ id: 'F1', type: 'task.failed', payload: failure });
    expect(screen.getByRole('group', { name: FAILED })).toBeInTheDocument();
    expect(screen.queryByText(/model unavailable/)).not.toBeInTheDocument();
    expect(screen.queryByText('@atlas is working…')).not.toBeInTheDocument();
  });

  it('surfaces a rejected send', async () => {
    const api = makeApi([ATLAS]);
    api.postMessage.mockRejectedValueOnce(new ApiError(413, 'too_large'));
    renderApp(api);
    await typeAndEnter('big');
    expect(await screen.findByText('Error: That message is too long.')).toBeInTheDocument();
  });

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
    api.getThreadEvents.mockResolvedValue({
      events: [{ id: 'R1', type: 'agent.reply', payload: { threadId: 'TH9', text: 'old reply' } }],
      nextAfter: null,
    });
    renderApp(api, makeAuth('tok'), undefined, { approvalId: 'AP1', threadId: 'TH9' });
    expect(await screen.findByText('Verified. You can approve now.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled();
    expect(await screen.findByText('old reply')).toBeInTheDocument();
    expect(api.listApprovals).toHaveBeenCalledWith(expect.objectContaining({ threadId: 'TH9' }));
    expect(api.getThreadEvents).toHaveBeenCalledWith('TH9', { after: undefined });
  });

  it('reopens the step-up thread with the approval agent, not the default', async () => {
    const api = makeApi([ATLAS, BOLT]);
    renderApp(api, makeAuth('tok'), undefined, {
      approvalId: 'AP1',
      threadId: 'TH9',
      agentId: 'A2',
    });
    expect(await screen.findByLabelText('Conversation with @bolt')).toBeInTheDocument();
    expect(screen.queryByLabelText('Conversation with @atlas')).not.toBeInTheDocument();
  });

  it('opens settings in a modal from the account menu, keeping the chat', async () => {
    renderApp(makeApi([ATLAS]));
    await typeAndEnter('keep me');
    fireEvent.click(screen.getByRole('button', { name: /Account menu for sam$/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Settings' }));
    const dialog = await screen.findByRole('dialog', { name: 'Settings' });
    expect(
      await within(dialog).findByRole('heading', { name: 'Settings', level: 2 }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Close settings' }));
    expect(screen.queryByRole('heading', { name: 'Settings', level: 2 })).toBeNull();
    expect(screen.getByText('keep me')).toBeVisible();
  });

  it('signs out from the account menu', async () => {
    const { auth } = renderApp(makeApi([ATLAS]));
    fireEvent.click(await screen.findByRole('button', { name: /Account menu for sam$/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }));
    expect(auth.signOut).toHaveBeenCalled();
  });

  it('shows the account button when there are no agents', async () => {
    renderApp(makeApi([]));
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
    renderApp(makeApi([ATLAS]), makeAuth('tok'), undefined, resume);
    expect(await screen.findByLabelText('Link code')).toHaveValue('ABCD2345');
  });

  it('starts a new thread when another agent is selected', async () => {
    const api = makeApi([ATLAS, BOLT]);
    renderApp(api);
    await typeAndEnter('one');
    fireEvent.click(screen.getByRole('button', { name: '@bolt' }));
    expect(screen.queryByText('one')).not.toBeInTheDocument();
    await typeAndEnter('two');
    const [first, second] = api.postMessage.mock.calls.map((call) => call[0]);
    expect(second.threadId).not.toBe(first.threadId);
    expect(second.targetAgentId).toBe('A2');
  });
});
