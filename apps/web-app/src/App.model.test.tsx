import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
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
const LABELS: Record<string, string> = { [OPENAI]: 'GPT-4o', [ANTHROPIC]: 'Claude Sonnet 4' };
const DEFAULT_BADGE = 'Model: Default model';
const SETTINGS_HEADING = 'Settings';

function makeApi() {
  return {
    getMe: jest.fn().mockResolvedValue({ userId: 'U', username: 's', defaultAgentId: null }),
    listAgents: jest.fn().mockResolvedValue({ agents: [AGENT], nextPageToken: null }),
    listModels: jest.fn().mockResolvedValue(readFixture('list-models.ok.json')),
    setAgentModel: jest.fn(),
    getAgent: jest.fn(),
    getAgentDetail: jest.fn().mockResolvedValue({ effective_model: null }),
    getAgentUsage: jest.fn().mockResolvedValue({ totals: { calls: 0 }, by_model: [] }),
    getThreadEvents: jest.fn().mockResolvedValue({ events: [], nextAfter: null }),
    listAgentThreads: jest.fn().mockResolvedValue({ threads: [] }),
    postMessage: jest.fn(),
    listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
    decideApproval: jest.fn(),
    listChannelIdentities: jest.fn().mockResolvedValue({ identities: [], nextPageToken: '' }),
    listAllRoutines: jest.fn().mockResolvedValue([]),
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
  fireEvent.click(screen.getByRole('button', { name: /Account menu for s$/ }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Settings' }));
}

const REFRESHING = 'Refreshing your agents…';

/** Opens the settings modal from the account menu; resolves on the settings page heading. */
async function openSettings(): Promise<HTMLElement> {
  fireEvent.click(await screen.findByRole('button', { name: /Account menu for s$/ }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Settings' }));
  return screen.findByRole('heading', { name: SETTINGS_HEADING });
}

/** Clicks the header model badge and resolves on the panel's Model select. */
async function openPanelFromBadge(): Promise<HTMLElement> {
  fireEvent.click(await screen.findByRole('button', { name: DEFAULT_BADGE }));
  return screen.findByRole('combobox', { name: 'Model' });
}

async function pickAndSave(value: string): Promise<HTMLElement> {
  const input = await screen.findByRole('combobox', { name: 'Model' });
  fireEvent.focus(input);
  const options = await screen.findAllByRole('option');
  const name = LABELS[value] as string;
  fireEvent.click(options.find((o) => o.textContent?.startsWith(name)) as HTMLElement);
  fireEvent.click(screen.getByRole('button', { name: 'Save model' }));
  const confirm = screen.queryByRole('button', { name: 'Confirm and save' });
  if (confirm) fireEvent.click(confirm);
  return input;
}

/** The rail's model badge text for the only agent. */
function railBadge(): HTMLElement {
  const rail = screen.getByRole('navigation', { name: 'Agents' });
  const item = within(rail).getByRole('button', { name: '@triage-bot' });
  return item.querySelector('.rail-item-model') as HTMLElement;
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

function reject(status: number, name: string): ApiError {
  return new ApiError(status, 'unknown', '', readFixture(name));
}

const PINNED = readFixture('set-model.200.json');

describe('App model picker in the agent panel', () => {
  it('opens the panel from the badge on the focused Model section', async () => {
    renderApp(makeApi());
    await openPanelFromBadge();
    const heading = screen.getByRole('heading', { name: 'Model for @triage-bot' });
    expect(screen.getByRole('region', { name: 'Model for @triage-bot' })).toBeInTheDocument();
    expect(heading).toHaveFocus();
  });

  it('applies a saved pin to the header badge and the next save version', async () => {
    const api = makeApi();
    api.setAgentModel.mockResolvedValue(PINNED);
    renderApp(api);
    await openPanelFromBadge();
    await pickAndSave(OPENAI);
    await screen.findByText('Model saved.');
    expect(screen.getByRole('button', { name: 'Model: gpt-4o' })).toBeInTheDocument();
    expect(railBadge()).toHaveTextContent('gpt-4o');
    await pickAndSave(ANTHROPIC);
    await waitFor(() => expect(api.setAgentModel).toHaveBeenCalledTimes(2));
    expect(api.setAgentModel.mock.calls[1][1].expected_version).toBe(4);
    expect(api.listAgents).toHaveBeenCalledTimes(1);
  });

  it('applies the agent of a 409 to the badge and the select', async () => {
    const api = makeApi();
    const stale = (readFixture('set-model.409.json') as { agent: Agent }).agent;
    api.setAgentModel.mockRejectedValue(reject(409, 'set-model.409.json'));
    renderApp(api);
    await openPanelFromBadge();
    const select = await pickAndSave(ANTHROPIC);
    await screen.findByText(/changed elsewhere/);
    expect(screen.getByRole('button', { name: `Model: ${stale.model_id}` })).toBeInTheDocument();
    expect(railBadge()).toHaveTextContent(stale.model_id as string);
    expect(select).toHaveValue('GPT-4o');
    expect(screen.getByRole('button', { name: 'Save model' })).toBeDisabled();
  });

  it('shows an inline alert and keeps the badge on a 422', async () => {
    const api = makeApi();
    api.setAgentModel.mockRejectedValue(reject(422, 'set-model.422-eval-required.json'));
    renderApp(api);
    await openPanelFromBadge();
    const select = await pickAndSave(OPENAI);
    expect(await screen.findByRole('alert')).toHaveTextContent(/needs a passing evaluation/);
    expect(select).toHaveValue('Platform default (not pinned)');
    expect(screen.getByRole('button', { name: DEFAULT_BADGE })).toBeInTheDocument();
    expect(railBadge()).toHaveTextContent('Default model');
  });

  it('shows an inline alert and keeps the badge on other errors', async () => {
    const api = makeApi();
    api.setAgentModel.mockRejectedValue(reject(404, 'set-model.404.json'));
    renderApp(api);
    await openPanelFromBadge();
    await pickAndSave(OPENAI);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save the model.');
    expect(screen.getByRole('button', { name: DEFAULT_BADGE })).toBeInTheDocument();
    expect(railBadge()).toHaveTextContent('Default model');
  });

  it('has no model picker in the settings modal', async () => {
    renderApp(makeApi());
    await openSettings();
    expect(screen.queryByRole('combobox', { name: 'Model' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save model' })).not.toBeInTheDocument();
  });
});

describe('App settings refresh', () => {
  const external = { ...(PINNED as object), version: 7 };

  it('shows an externally changed pin in the badge and saves with its version', async () => {
    const api = makeApi();
    listSequence(api, page(AGENT), page(external));
    api.setAgentModel.mockResolvedValue(PINNED);
    renderApp(api);
    await openSettings();
    fireEvent.click(screen.getByRole('button', { name: 'Close settings' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Model: gpt-4o' }));
    await pickAndSave(ANTHROPIC);
    await waitFor(() => expect(api.setAgentModel).toHaveBeenCalledTimes(1));
    expect(api.setAgentModel.mock.calls[0][1].expected_version).toBe(7);
  });

  it('keeps the old list when the refresh fails', async () => {
    const api = makeApi();
    listSequence(api, page(AGENT), new Error('down'));
    renderApp(api);
    await openSettings();
    expect(screen.getByRole('dialog', { name: 'Settings' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close settings' }));
    expect(screen.getByRole('button', { name: DEFAULT_BADGE })).toBeInTheDocument();
  });

  it('signs the user out when the refresh is unauthorized', async () => {
    const api = makeApi();
    const denied = new ApiError(401, 'unauthorized', 'unauthorized', {});
    listSequence(api, page(AGENT), page(AGENT), denied);
    renderApp(api);
    await openSettings();
    fireEvent.click(screen.getByRole('button', { name: 'Close settings' }));
    fireEvent.click(screen.getByRole('button', { name: /Account menu for s$/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Settings' }));
    expect(await screen.findByText('Sign in to talk to your agents')).toBeInTheDocument();
  });
});

describe('App settings refresh edge cases', () => {
  it('shows a status while the refresh is pending', async () => {
    const api = makeApi();
    const refresh = deferred<unknown>();
    api.listAgents.mockResolvedValueOnce(page(AGENT));
    api.listAgents.mockReturnValueOnce(refresh.promise);
    renderApp(api);
    await screen.findByRole('button', { name: /Account menu for s$/ });
    chooseSettings();
    const statuses = screen.getAllByRole('status');
    expect(statuses.some((el) => el.textContent === REFRESHING)).toBe(true);
    await act(async () => refresh.resolve(page(AGENT)));
    await waitFor(() => expect(screen.queryByText(REFRESHING)).not.toBeInTheDocument());
  });

  it('does not refetch on the initial open from a settings resume', async () => {
    const api = makeApi();
    renderApp(api, { returnTo: 'settings' });
    await screen.findByRole('heading', { name: SETTINGS_HEADING });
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
    await screen.findByRole('button', { name: /Account menu for s$/ });
    chooseSettings();
    fireEvent.click(screen.getByRole('button', { name: 'Close settings' }));
    chooseSettings();
  }

  it('does not let an older refresh overwrite a newer one', async () => {
    const a = deferred<unknown>();
    const b = deferred<unknown>();
    await reopenWith(a.promise, b.promise);
    await act(async () => b.resolve(page(PINNED)));
    await screen.findByRole('heading', { name: SETTINGS_HEADING });
    await act(async () => a.resolve(page(AGENT)));
    fireEvent.click(screen.getByRole('button', { name: 'Close settings' }));
    expect(screen.getByRole('button', { name: 'Model: gpt-4o' })).toBeInTheDocument();
  });

  it('keeps refreshing while the newer refresh is pending', async () => {
    const a = deferred<unknown>();
    const b = deferred<unknown>();
    await reopenWith(a.promise, b.promise);
    await act(async () => a.resolve(page(AGENT)));
    expect(screen.getByText(REFRESHING)).toBeInTheDocument();
    await act(async () => b.resolve(page(AGENT)));
    await screen.findByRole('heading', { name: SETTINGS_HEADING });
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
    await screen.findByRole('button', { name: /Account menu for s$/ });
    chooseSettings();
    await act(async () => refresh.resolve(second));
    await waitFor(() => expect(screen.queryByText(REFRESHING)).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Close settings' }));
    expect(screen.getByRole('button', { name: /Account menu for s$/ })).toHaveFocus();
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
