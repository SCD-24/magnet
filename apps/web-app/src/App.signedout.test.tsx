import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { App } from './App';
import { ApiError } from './api';
import { findComposer } from './test/composer';

const PROMPT = 'Sign in to talk to your agents';
const ATLAS = { id: 'A1', handle: 'atlas', status: 'active' };

function makeApi() {
  return {
    getMe: jest.fn().mockResolvedValue({ userId: 'U', username: 'sam', defaultAgentId: null }),
    listAgents: jest.fn().mockResolvedValue({ agents: [ATLAS], nextPageToken: null }),
    getLatestThreadEvents: jest.fn(),
    listAgentThreads: jest.fn().mockResolvedValue({ threads: [] }),
    postMessage: jest.fn().mockResolvedValue({ eventId: 'E0' }),
    listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
  };
}

function makeAuth(token: string | null) {
  const auth = {
    load: jest.fn().mockResolvedValue(token),
    getToken: () => token,
    signIn: jest.fn().mockResolvedValue(undefined),
    signOut: jest.fn().mockResolvedValue(undefined),
    completeSignIn: jest.fn(),
    stepUp: jest.fn().mockResolvedValue(undefined),
    listener: undefined as ((t: string | null) => void) | undefined,
    onChange: jest.fn((cb: (t: string | null) => void) => {
      auth.listener = cb;
      return () => undefined;
    }),
  };
  return auth;
}

type Auth = ReturnType<typeof makeAuth>;

function open(auth: Auth, api = makeApi(), signInError?: string) {
  let stream: { onAuthError: () => void } | undefined;
  const factory = jest.fn((h: { onAuthError: () => void }) => {
    stream = h;
    return () => undefined;
  });
  render(
    <StrictMode>
      <App
        auth={auth}
        api={api as never}
        stream={factory as never}
        newId={() => 'N1'}
        signInError={signInError}
      />
    </StrictMode>,
  );
  return { api, getStream: () => stream };
}

describe('App signed-out behaviour', () => {
  it('calls signIn once without a click and shows the status', async () => {
    const auth = makeAuth(null);
    open(auth);
    expect(await screen.findByText('Redirecting to sign-in…')).toHaveAttribute('role', 'status');
    expect(auth.signIn).toHaveBeenCalledTimes(1);
  });

  it('does not auto sign in when a sign-in error is set', async () => {
    const auth = makeAuth(null);
    open(auth, makeApi(), 'Sign-in failed. Try again.');
    expect(await screen.findByRole('alert')).toHaveTextContent('Sign-in failed. Try again.');
    expect(screen.getByText(PROMPT)).toBeInTheDocument();
    expect(auth.signIn).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(auth.signIn).toHaveBeenCalledTimes(1);
  });

  it('shows the button without signIn after a 401 on send', async () => {
    const auth = makeAuth('tok');
    const api = makeApi();
    api.postMessage.mockRejectedValueOnce(new ApiError(401, 'unauthorized'));
    open(auth, api);
    const box = await findComposer();
    fireEvent.change(box, { target: { value: 'hi' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeInTheDocument();
    expect(auth.signIn).not.toHaveBeenCalled();
  });

  it('shows the button without signIn after a stream auth error', async () => {
    const auth = makeAuth('tok');
    const { getStream } = open(auth);
    await findComposer();
    // The chat subscribes after its thread lookup settles (the rail stream registers first): retry.
    await waitFor(() => {
      act(() => getStream()?.onAuthError());
      expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument();
    });
    expect(auth.signIn).not.toHaveBeenCalled();
  });

  it('shows an alert and the button when signIn rejects', async () => {
    const auth = makeAuth(null);
    auth.signIn.mockRejectedValue(new Error('down'));
    open(auth);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not reach sign-in');
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument();
    expect(auth.signIn).toHaveBeenCalledTimes(1);
  });

  it('does not auto sign in when the token is cleared mid-session', async () => {
    const auth = makeAuth('tok');
    open(auth);
    await findComposer();
    act(() => auth.listener?.(null));
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeInTheDocument();
    expect(auth.signIn).not.toHaveBeenCalled();
  });
});
