import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { ApiError, createApi, describeApiError } from './api';
import { resetEndedReloadGuard } from './ErasurePendingScreen';
import { baseAppApi, makeAuth, renderApp } from './test/appHarness';

const HEADING = 'Account scheduled for deletion';
const GRACE = '2026-12-20T10:00:00.000Z';

function pending() {
  return new ApiError(403, 'account_erasure_pending');
}

/** getMe refuses once with the gate code, then answers (the account was restored). */
function gatedApi(erasure: object) {
  const getMe = jest
    .fn()
    .mockRejectedValueOnce(pending())
    .mockResolvedValue({ userId: 'U', username: 's', defaultAgentId: null });
  return { api: baseAppApi({ getMe }), accountErasure: erasure };
}

function erasureClient(cancel: jest.Mock) {
  return {
    getStatus: jest.fn().mockResolvedValue({ state: 'pending', graceUntil: GRACE }),
    cancel,
  };
}

describe('api code for account_erasure_pending', () => {
  const fetchMock = jest.fn();
  const api = createApi({ apiUrl: 'http://api', ingestionUrl: 'http://i', getToken: () => 'tok' });
  beforeEach(() => {
    fetchMock.mockReset();
    (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;
  });

  it('maps a 403 account_erasure_pending to its own code, not unknown', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 403,
      json: async () => ({ code: 'account_erasure_pending' }),
    });
    await expect(api.getMe()).rejects.toMatchObject({ code: 'account_erasure_pending' });
  });

  it('does not map the code on another status', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => ({ code: 'account_erasure_pending' }),
    });
    await expect(api.getMe()).rejects.toMatchObject({ code: 'unknown' });
  });

  it('has its own message', () => {
    expect(describeApiError(pending())).toBe('Your account is scheduled for deletion.');
  });
});

describe('App erasure pending screen', () => {
  // Pin the zone and the locale so the asserted text does not depend on the machine running CI.
  const RealFormat = Intl.DateTimeFormat;
  beforeAll(() => {
    jest
      .spyOn(Intl, 'DateTimeFormat')
      .mockImplementation(
        ((_locale: unknown, options?: Intl.DateTimeFormatOptions) =>
          new RealFormat('en-US', { ...options, timeZone: 'America/Los_Angeles' })) as never,
      );
  });
  afterAll(() => jest.restoreAllMocks());
  beforeEach(() => {
    window.sessionStorage.clear();
    resetEndedReloadGuard();
  });

  it('shows the notice and the grace date, opens no stream and loads no agents', async () => {
    const stream = jest.fn(() => () => undefined);
    const erasure = erasureClient(jest.fn());
    const { api, accountErasure } = gatedApi(erasure);
    renderApp({ api, accountErasure, stream });
    expect(await screen.findByRole('heading', { name: HEADING })).toBeInTheDocument();
    await waitFor(() => expect(erasure.getStatus).toHaveBeenCalled());
    const deadline = await screen.findByText(/December 20, 2026/);
    expect(deadline.tagName).toBe('TIME');
    expect(deadline).toHaveAttribute('datetime', GRACE);
    expect(deadline).toHaveTextContent(/^December 20, 2026 at 2:00\s?AM PST$/);
    expect(api.listAgents).not.toHaveBeenCalled();
    expect(stream).not.toHaveBeenCalled();
  });

  it('cancels the request and loads the session again', async () => {
    const cancel = jest.fn().mockResolvedValue(undefined);
    const { api, accountErasure } = gatedApi(erasureClient(cancel));
    renderApp({ api, accountErasure });
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel deletion' }));
    await waitFor(() => expect(api.listAgents).toHaveBeenCalled());
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('heading', { name: HEADING })).not.toBeInTheDocument();
  });

  it('starts the step-up redirect, carrying the cancel, when the sign-in is stale', async () => {
    const cancel = jest.fn().mockRejectedValue(new ApiError(403, 'step_up_required'));
    const auth = makeAuth();
    auth.stepUp.mockResolvedValue(undefined);
    const { api, accountErasure } = gatedApi(erasureClient(cancel));
    renderApp({ api, accountErasure, auth });
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel deletion' }));
    await waitFor(() =>
      expect(auth.stepUp).toHaveBeenCalledWith({ approvalId: '', cancelErasure: true }),
    );
    expect(api.listAgents).not.toHaveBeenCalled();
  });

  it('says so when the cancel fails, and lets the user try again', async () => {
    const cancel = jest.fn().mockRejectedValue(new ApiError(503, 'unknown'));
    renderApp(gatedApi(erasureClient(cancel)));
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel deletion' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not cancel the deletion');
    expect(screen.getByRole('button', { name: 'Cancel deletion' })).toBeEnabled();
  });

  it('reloads when the request already ended (404)', async () => {
    const cancel = jest.fn().mockRejectedValue(new ApiError(404, 'not_found'));
    const { api, accountErasure } = gatedApi(erasureClient(cancel));
    renderApp({ api, accountErasure });
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel deletion' }));
    await waitFor(() => expect(api.listAgents).toHaveBeenCalled());
  });

  it('shows the return-from-step-up hint and signs out on request', async () => {
    const auth = makeAuth();
    renderApp({
      ...gatedApi(erasureClient(jest.fn())),
      auth,
      resume: { approvalId: '', cancelErasure: true },
    });
    expect(await screen.findByText(/Select Cancel deletion to finish/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(auth.signOut).toHaveBeenCalled();
  });

  it('offers no cancel button without an erasure client, only sign out', async () => {
    const api = baseAppApi({ getMe: jest.fn().mockRejectedValue(pending()) });
    renderApp({ api });
    expect(await screen.findByRole('heading', { name: HEADING })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel deletion' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeInTheDocument();
  });

  it('says what the deadline means, without promising when the deletion runs', async () => {
    renderApp(gatedApi(erasureClient(jest.fn())));
    expect(await screen.findByText(/You can cancel until/)).toHaveTextContent(
      /After that, deletion can start and cannot be undone/,
    );
  });

  it('tells the user to cancel now when the deadline is unknown', async () => {
    const erasure = erasureClient(jest.fn());
    erasure.getStatus.mockResolvedValue({ state: 'pending', graceUntil: null });
    renderApp(gatedApi(erasure));
    expect(await screen.findByText(/Cancel now to keep your account/)).toBeInTheDocument();
    expect(screen.queryByText(/within 14 days/)).not.toBeInTheDocument();
  });

  it('hides Cancel deletion and says so once the deletion has started', async () => {
    const erasure = erasureClient(jest.fn());
    erasure.getStatus.mockResolvedValue({ state: 'running', graceUntil: GRACE });
    renderApp(gatedApi(erasure));
    expect(await screen.findByText(/Deletion has started and cannot be cancelled/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Cancel deletion' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeInTheDocument();
  });

  it.each(['none', 'cancelled', 'done'])(
    'reloads the session instead of showing the notice when the state is %s',
    async (state) => {
      const erasure = erasureClient(jest.fn());
      erasure.getStatus.mockResolvedValue({ state, graceUntil: GRACE });
      const { api, accountErasure } = gatedApi(erasure);
      renderApp({ api, accountErasure });
      await waitFor(() => expect(api.listAgents).toHaveBeenCalled());
    },
  );

  it('reloads for an ended state only once while the gate stays', async () => {
    const erasure = erasureClient(jest.fn());
    erasure.getStatus.mockResolvedValue({ state: 'cancelled', graceUntil: GRACE });
    const getMe = jest.fn().mockRejectedValue(pending());
    renderApp({ api: baseAppApi({ getMe }), accountErasure: erasure });
    await screen.findByRole('heading', { name: HEADING });
    await waitFor(() => expect(getMe).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(getMe).toHaveBeenCalledTimes(2);
  });

  it('still reloads only once while the gate stays when sessionStorage throws', async () => {
    // Only the reload guard's key is blocked; the rest of the app keeps its storage.
    const realGet = Storage.prototype.getItem;
    const realSet = Storage.prototype.setItem;
    const storage = jest.spyOn(Storage.prototype, 'getItem').mockImplementation(function (
      this: Storage,
      key: string,
    ) {
      if (key === 'erasure-ended-reload') throw new Error('storage blocked');
      return realGet.call(this, key);
    });
    const setItem = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (key === 'erasure-ended-reload') throw new Error('storage blocked');
      realSet.call(this, key, value);
    });
    try {
      const erasure = erasureClient(jest.fn());
      erasure.getStatus.mockResolvedValue({ state: 'cancelled', graceUntil: GRACE });
      const getMe = jest.fn().mockRejectedValue(pending());
      renderApp({ api: baseAppApi({ getMe }), accountErasure: erasure });
      await screen.findByRole('heading', { name: HEADING });
      await waitFor(() => expect(getMe).toHaveBeenCalledTimes(2));
      cleanup();
      // A fresh mount (a new page load keeps the module state) must not reload again.
      renderApp({ api: baseAppApi({ getMe }), accountErasure: erasure });
      await screen.findByRole('heading', { name: HEADING });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(getMe).toHaveBeenCalledTimes(3);
    } finally {
      storage.mockRestore();
      setItem.mockRestore();
    }
  });
});
