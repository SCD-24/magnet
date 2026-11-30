import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from './App';
import { ApiError, type Agent, type ApiEvent } from './api';
import type { StepUpState } from './auth';
import type { StreamHandlers } from './stream';
import { makeApi } from './test/appApi-harness';
import { findComposer } from './test/composer';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active' };
const FAILED = 'Something went wrong and @atlas stopped.';
const BOLT: Agent = { id: 'A2', handle: 'bolt', status: 'active' };

let handlers: StreamHandlers;
let counter = 0;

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

beforeEach(() => window.localStorage.clear());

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
    api.getLatestThreadEvents.mockResolvedValueOnce({
      events: [],
      prevBefore: 'P1',
      openTasks: [],
    });
    api.getThreadEventsBefore.mockResolvedValueOnce({
      events: [{ id: 'R1', type: 'agent.reply', payload: reply }],
      prevBefore: null,
    });
    await act(async () => handlers.onReconnect());
    expect(api.getLatestThreadEvents).toHaveBeenCalledWith(threadId);
    expect(api.getThreadEventsBefore).toHaveBeenCalledWith(threadId, 'P1');
    expect(await screen.findByText('late reply')).toBeInTheDocument();
  });

  it('catches up a task.failed with its threadId and stops working', async () => {
    const api = makeApi([ATLAS]);
    const threadId = await sendAndGetThread(api);
    emit({ id: 'C1', type: 'task.created', payload: { taskId: 'T1', threadId } });
    const failed = { taskId: 'T1', threadId, error: 'lost' };
    api.getLatestThreadEvents.mockResolvedValueOnce({
      events: [{ id: 'F1', type: 'task.failed', payload: failed }],
      prevBefore: null,
      openTasks: [],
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
    expect(
      await screen.findByText(
        'Error: That message is over 8,000 characters. Shorten it or split it into two messages.',
      ),
    ).toBeInTheDocument();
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

  it('makes the chosen agent the default so the old default can be archived', async () => {
    const api = makeApi([ATLAS, BOLT], 'A1');
    api.setDefaultAgent.mockResolvedValueOnce({ defaultAgentId: 'A2' });
    renderApp(api);
    await findComposer();
    const rail = within(screen.getByRole('navigation', { name: 'Agents' }));
    fireEvent.contextMenu(rail.getByRole('button', { name: /^@bolt/ }));
    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: 'Open details' }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Make default agent' }));
    });
    expect(api.setDefaultAgent).toHaveBeenCalledWith('A2');
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Make default agent' })).not.toBeInTheDocument(),
    );
    fireEvent.click(rail.getByRole('button', { name: /^@atlas/ }));
    const zone = within(screen.getByRole('region', { name: 'Danger zone' }));
    expect(zone.getByRole('button', { name: 'Archive agent' })).not.toHaveAttribute(
      'aria-disabled',
    );
  });
});
