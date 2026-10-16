import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { App } from './App';
import { ApiError, type Agent } from './api';
import { readFixture } from './test/contractFixtures';
import { useSession } from './useSession';

const AGENT = {
  id: '01J0000000000000000000AGNT',
  handle: 'triage-bot',
  status: 'active',
  version: 3,
  model_provider: null,
  model_id: null,
} as Agent;
const OPENAI = JSON.stringify(['openai', 'gpt-4o']);
const ANTHROPIC = JSON.stringify(['anthropic', 'claude-sonnet-4']);

function makeApi() {
  return {
    getMe: jest.fn().mockResolvedValue({ userId: 'U', username: 's', defaultAgentId: null }),
    listAgents: jest.fn().mockResolvedValue({ agents: [AGENT], nextPageToken: null }),
    listModels: jest.fn().mockResolvedValue(readFixture('list-models.ok.json')),
    setAgentModel: jest.fn(),
    getAgent: jest.fn(),
    getThreadEvents: jest.fn().mockResolvedValue({ events: [], nextAfter: null }),
    postMessage: jest.fn(),
    listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
    decideApproval: jest.fn(),
    listChannelIdentities: jest.fn().mockResolvedValue({ identities: [], nextPageToken: '' }),
    getNotificationPrefs: jest.fn().mockResolvedValue({
      quietStartMin: null,
      quietEndMin: null,
      timezone: 'UTC',
      batchWindowSecs: 300,
    }),
  };
}

function makeAuth() {
  return {
    load: jest.fn().mockResolvedValue('tok'),
    getToken: () => 'tok',
    signIn: jest.fn(),
    signOut: jest.fn(),
    completeSignIn: jest.fn(),
    stepUp: jest.fn(),
    onChange: jest.fn(() => () => undefined),
  };
}

function renderApp(api: ReturnType<typeof makeApi>, resume?: unknown): void {
  const stream = () => () => undefined;
  const props = { auth: makeAuth(), api: api as never, stream, newId: () => 'N1' };
  render(<App {...props} resume={resume as never} />);
}

/** A promise settled from the outside. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function chooseSettings(): void {
  fireEvent.click(screen.getByRole('button', { name: 'Account menu for s' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Settings' }));
}

const REFRESHING = 'Refreshing your agents…';

async function openSettings(): Promise<HTMLElement> {
  fireEvent.click(await screen.findByRole('button', { name: 'Account menu for s' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Settings' }));
  return screen.findByRole('combobox', { name: 'Model' });
}

async function pickAndSave(value: string): Promise<HTMLElement> {
  const select = await screen.findByRole('combobox', { name: 'Model' });
  fireEvent.change(select, { target: { value } });
  fireEvent.click(screen.getByRole('button', { name: 'Save model' }));
  return select;
}

async function reopenSettings(): Promise<HTMLElement> {
  fireEvent.click(screen.getByRole('button', { name: 'Close settings' }));
  return openSettings();
}

function page(agent: unknown) {
  return { agents: [agent], nextPageToken: null };
}

/** Queues listAgents results: load, first open refresh, second open refresh, ... */
function listSequence(api: ReturnType<typeof makeApi>, ...steps: unknown[]): void {
  steps.forEach((step) =>
    step instanceof Error
      ? api.listAgents.mockRejectedValueOnce(step)
      : api.listAgents.mockResolvedValueOnce(step),
  );
}

const PINNED = readFixture('set-model.200.json');

describe('App agent list after a model save', () => {
  it('refetches on reopen and saves with the server version', async () => {
    const api = makeApi();
    listSequence(api, page(AGENT), page(AGENT), page(PINNED));
    api.setAgentModel.mockResolvedValue(PINNED);
    renderApp(api);
    await openSettings();
    await pickAndSave(OPENAI);
    await screen.findByText('Model saved.');
    const select = await reopenSettings();
    expect(api.listAgents).toHaveBeenCalledTimes(3);
    expect(select).toHaveValue(OPENAI);
    expect(screen.getByRole('button', { name: 'Save model' })).toBeDisabled();
    await pickAndSave(ANTHROPIC);
    await waitFor(() => expect(api.setAgentModel).toHaveBeenCalledTimes(2));
    expect(api.setAgentModel.mock.calls[1][1].expected_version).toBe(4);
  });

  it('updates the list from a 409 the same way', async () => {
    const api = makeApi();
    const body = readFixture('set-model.409.json');
    api.setAgentModel.mockRejectedValue(new ApiError(409, 'conflict', 'version_conflict', body));
    listSequence(api, page(AGENT), page(AGENT), page(PINNED));
    renderApp(api);
    await openSettings();
    await pickAndSave(ANTHROPIC);
    await screen.findByText(/changed elsewhere/);
    const select = await reopenSettings();
    expect(select).toHaveValue(OPENAI);
    expect(screen.getByRole('button', { name: 'Save model' })).toBeDisabled();
  });
});

describe('App settings refresh', () => {
  const external = { ...(PINNED as object), version: 7 };

  it('shows an externally changed pin and saves with its version', async () => {
    const api = makeApi();
    listSequence(api, page(AGENT), page(AGENT), page(external));
    api.setAgentModel.mockResolvedValue(PINNED);
    renderApp(api);
    await openSettings();
    const select = await reopenSettings();
    expect(select).toHaveValue(OPENAI);
    await pickAndSave(ANTHROPIC);
    await waitFor(() => expect(api.setAgentModel).toHaveBeenCalledTimes(1));
    expect(api.setAgentModel.mock.calls[0][1].expected_version).toBe(7);
  });

  it('keeps the old list when the refresh fails', async () => {
    const api = makeApi();
    listSequence(api, page(AGENT), page(AGENT), new Error('down'));
    renderApp(api);
    await openSettings();
    const select = await reopenSettings();
    expect(select).toHaveValue('');
    expect(screen.getByRole('dialog', { name: 'Settings' })).toBeInTheDocument();
  });

  it('signs the user out when the refresh is unauthorized', async () => {
    const api = makeApi();
    const denied = new ApiError(401, 'unauthorized', 'unauthorized', {});
    listSequence(api, page(AGENT), page(AGENT), denied);
    renderApp(api);
    await openSettings();
    fireEvent.click(screen.getByRole('button', { name: 'Close settings' }));
    fireEvent.click(screen.getByRole('button', { name: 'Account menu for s' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Settings' }));
    expect(await screen.findByText('Sign in to talk to your agents')).toBeInTheDocument();
  });
});

describe('App settings refresh edge cases', () => {
  it('keeps the saved pin and version when the reopen refresh fails', async () => {
    const api = makeApi();
    listSequence(api, page(AGENT), page(AGENT), new Error('down'));
    api.setAgentModel.mockResolvedValue(PINNED);
    renderApp(api);
    await openSettings();
    await pickAndSave(OPENAI);
    await screen.findByText('Model saved.');
    const select = await reopenSettings();
    expect(select).toHaveValue(OPENAI);
    await pickAndSave(ANTHROPIC);
    await waitFor(() => expect(api.setAgentModel).toHaveBeenCalledTimes(2));
    expect(api.setAgentModel.mock.calls[1][1].expected_version).toBe(4);
  });

  it('shows a status while the refresh is pending', async () => {
    const api = makeApi();
    const refresh = deferred<unknown>();
    api.listAgents.mockResolvedValueOnce(page(AGENT));
    api.listAgents.mockReturnValueOnce(refresh.promise);
    renderApp(api);
    await screen.findByRole('button', { name: 'Account menu for s' });
    chooseSettings();
    expect(screen.getByRole('status')).toHaveTextContent(REFRESHING);
    await act(async () => refresh.resolve(page(AGENT)));
    await waitFor(() => expect(screen.queryByText(REFRESHING)).not.toBeInTheDocument());
  });

  it('does not refetch on the initial open from a settings resume', async () => {
    const api = makeApi();
    renderApp(api, { returnTo: 'settings' });
    await screen.findByRole('combobox', { name: 'Model' });
    expect(api.listAgents).toHaveBeenCalledTimes(1);
    expect(api.getMe).toHaveBeenCalledTimes(1);
  });
});

describe('App overlapping refreshes', () => {
  async function reopenWith(a: Promise<unknown>, b: Promise<unknown>) {
    const api = makeApi();
    api.listAgents.mockResolvedValueOnce(page(AGENT));
    api.listAgents.mockReturnValueOnce(a);
    api.listAgents.mockReturnValueOnce(b);
    renderApp(api);
    await screen.findByRole('button', { name: 'Account menu for s' });
    chooseSettings();
    fireEvent.click(screen.getByRole('button', { name: 'Close settings' }));
    chooseSettings();
  }

  it('does not let an older refresh overwrite a newer one', async () => {
    const a = deferred<unknown>();
    const b = deferred<unknown>();
    await reopenWith(a.promise, b.promise);
    await act(async () => b.resolve(page(PINNED)));
    const select = await screen.findByRole('combobox', { name: 'Model' });
    await act(async () => a.resolve(page(AGENT)));
    expect(select).toHaveValue(OPENAI);
  });

  it('keeps refreshing while the newer refresh is pending', async () => {
    const a = deferred<unknown>();
    const b = deferred<unknown>();
    await reopenWith(a.promise, b.promise);
    await act(async () => a.resolve(page(AGENT)));
    expect(screen.getByText(REFRESHING)).toBeInTheDocument();
    await act(async () => b.resolve(page(AGENT)));
    await screen.findByRole('combobox', { name: 'Model' });
  });
});

describe('SettingsModal focus restore across layouts', () => {
  const NONE = { agents: [], nextPageToken: null };

  it.each([
    ['no agents to one agent', NONE, page(AGENT)],
    ['one agent to no agents', page(AGENT), NONE],
  ])('refocuses the account menu trigger: %s', async (_name, first, second) => {
    const api = makeApi();
    const refresh = deferred<unknown>();
    api.listAgents.mockResolvedValueOnce(first);
    api.listAgents.mockReturnValueOnce(refresh.promise);
    renderApp(api);
    await screen.findByRole('button', { name: 'Account menu for s' });
    chooseSettings();
    await act(async () => refresh.resolve(second));
    await waitFor(() => expect(screen.queryByText(REFRESHING)).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Close settings' }));
    expect(screen.getByRole('button', { name: 'Account menu for s' })).toHaveFocus();
  });
});

describe('useSession refresh', () => {
  it('replaces the agents when ready', async () => {
    const api = makeApi();
    const hook = renderHook(() => useSession(makeAuth(), api as never));
    await waitFor(() => expect(hook.result.current.phase).toBe('ready'));
    api.listAgents.mockResolvedValue(page(PINNED));
    await act(() => hook.result.current.refresh());
    expect(hook.result.current.agents[0]).toEqual(PINNED);
  });

  it('ignores the result when not ready', async () => {
    const api = makeApi();
    const auth = { ...makeAuth(), load: jest.fn().mockResolvedValue(null) };
    const hook = renderHook(() => useSession(auth, api as never));
    await waitFor(() => expect(hook.result.current.phase).toBe('signedOut'));
    await act(() => hook.result.current.refresh());
    expect(hook.result.current.phase).toBe('signedOut');
    expect(hook.result.current.agents).toEqual([]);
  });
});

describe('useSession applyAgent', () => {
  const pin = { version: 9, model_provider: 'openai', model_id: 'gpt-4o' };

  async function ready() {
    const auth = makeAuth();
    const api = makeApi() as never;
    const hook = renderHook(() => useSession(auth, api));
    await waitFor(() => expect(hook.result.current.phase).toBe('ready'));
    return hook;
  }

  it('updates the pin of a known agent', async () => {
    const { result } = await ready();
    act(() => result.current.applyAgent(AGENT.id, pin));
    expect(result.current.agents[0]).toEqual({ ...AGENT, ...pin });
  });

  it('ignores an unknown id', async () => {
    const { result } = await ready();
    const before = result.current.agents;
    act(() => result.current.applyAgent('missing', pin));
    expect(result.current.agents).toEqual(before);
  });
});
