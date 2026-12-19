import { act, renderHook } from '@testing-library/react';
import type { SecretSummary } from '@magnet/api-contract/secrets';
import { ApiError } from '../api';
import type { SecretsApi } from '../secretsApi';
import { initialChatState, type ChatState } from './chatTypes';
import {
  SECRET_POLL_MS,
  SECRET_THROTTLE_MS,
  secretAgentName,
  secretAgentsText,
  secretsOfThread,
  useSecretRequests,
} from './secretRequests';

const ROW: SecretSummary = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'github-token',
  host: 'api.github.com',
  scheme: 'bearer',
  status: 'pending',
  reason: 'To read the repo',
  requestedByAgent: 'A1',
  taskId: 'T1',
  createdAt: '2026-01-01T00:00:00.000Z',
  setAt: null,
  pathPrefixes: [],
  agentIds: [],
  unscopedDefault: false,
  respectExistingAuth: false,
  askEachTime: false,
  allowUnattended: false,
  injections: [],
};
const OTHER: SecretSummary = {
  ...ROW,
  id: '22222222-2222-4222-8222-222222222222',
  name: 'other-token',
  taskId: 'T2',
};

const client = (rows: SecretSummary[] = [ROW]) => ({
  list: jest.fn().mockResolvedValue(rows),
  create: jest.fn(),
  setValue: jest.fn(),
  revoke: jest.fn(),
  updateRouting: jest.fn(),
  deleteRecord: jest.fn(),
  publicValues: jest.fn().mockResolvedValue([]),
});

function setup(api: SecretsApi, first: Partial<ChatState> = {}) {
  const onUnauthorized = jest.fn();
  const view = renderHook(
    ({ state }: { state: ChatState }) => useSecretRequests(api, state, onUnauthorized),
    { initialProps: { state: { ...initialChatState, ...first } } },
  );
  const update = (state: Partial<ChatState>) =>
    act(async () => view.rerender({ state: { ...initialChatState, ...state } }));
  return { ...view, update, onUnauthorized };
}

const flush = () => act(async () => undefined);
const tick = (ms: number) => act(async () => void jest.advanceTimersByTime(ms));

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe('secretsOfThread', () => {
  it('keeps only rows whose task belongs to the thread', () => {
    expect(secretsOfThread([ROW, OTHER], ['T1'])).toEqual([ROW]);
    expect(secretsOfThread([{ ...ROW, taskId: null }], ['T1'])).toEqual([]);
  });

  it("keeps a row the server names this thread's, though its task is older than the history", () => {
    const old = { ...OTHER, threadId: 'TH1' };
    expect(secretsOfThread([ROW, old], ['T1'], 'TH1')).toEqual([ROW, old]);
    expect(secretsOfThread([old], [], 'TH2')).toEqual([]);
    expect(secretsOfThread([{ ...OTHER, threadId: null }], [], 'TH1')).toEqual([]);
  });
});

describe('secretAgentName', () => {
  const agents = [{ id: 'A1', handle: 'atlas', status: 'active' }];

  it('uses the handle of a known agent and falls back for any other', () => {
    expect(secretAgentName(agents, 'A1')).toBe('@atlas');
    expect(secretAgentName(agents, 'gone')).toBe('An agent');
    expect(secretAgentName(agents, null)).toBe('An agent');
  });
});

describe('secretAgentsText', () => {
  const agents = [{ id: 'A1', handle: 'atlas', status: 'active' }];

  it('says No agents for an empty list, since then no agent can use the secret', () => {
    expect(secretAgentsText({ ...ROW, agentIds: [] }, agents)).toBe('No agents');
    expect(secretAgentsText({ ...ROW, agentIds: ['A1'] }, agents)).toBe('@atlas');
  });
});

describe('useSecretRequests', () => {
  it('asks for pending secrets and shows only those of the thread', async () => {
    const api = client([ROW, OTHER]);
    const { result } = setup(api, { tasks: ['T1'] });
    await flush();
    expect(api.list).toHaveBeenCalledWith({ status: 'pending' });
    expect(result.current.requests).toEqual([ROW]);
  });

  it("shows a row of the thread's whose task is older than the loaded history", async () => {
    const old = { ...OTHER, threadId: 'TH1' };
    const api = client([old]);
    const onUnauthorized = jest.fn();
    const { result } = renderHook(() =>
      useSecretRequests(api, initialChatState, onUnauthorized, 'TH1'),
    );
    await flush();
    expect(result.current.requests).toEqual([old]);
  });

  it('shows a row once its task.created arrives, without another fetch', async () => {
    const api = client();
    const { result, update } = setup(api);
    await flush();
    expect(result.current.requests).toEqual([]);
    api.list.mockClear();
    api.list.mockImplementation(() => new Promise(() => undefined));
    await update({ tasks: ['T1'] });
    expect(result.current.requests).toEqual([ROW]);
  });

  it('polls while a task runs and finds a row with no task.* event at all', async () => {
    const api = client([]);
    const state = { tasks: ['T1'], pending: ['T1'], working: true };
    const { result } = setup(api, state);
    await flush();
    expect(result.current.requests).toEqual([]);
    api.list.mockResolvedValue([ROW]);
    await tick(SECRET_POLL_MS);
    expect(result.current.requests).toEqual([ROW]);
  });

  it('does not poll when idle, and stops when the task ends or on unmount', async () => {
    const api = client([]);
    const { update, unmount } = setup(api, { tasks: ['T1'] });
    await flush();
    api.list.mockClear();
    await tick(SECRET_POLL_MS * 3);
    expect(api.list).not.toHaveBeenCalled();

    await update({ tasks: ['T1'], pending: ['T1'], working: true });
    await tick(SECRET_THROTTLE_MS);
    api.list.mockClear();
    await tick(SECRET_POLL_MS);
    expect(api.list).toHaveBeenCalledTimes(1);

    await update({ tasks: ['T1'] });
    await tick(SECRET_THROTTLE_MS);
    api.list.mockClear();
    await tick(SECRET_POLL_MS * 3);
    expect(api.list).not.toHaveBeenCalled();

    await update({ tasks: ['T1'], pending: ['T1'], working: true });
    api.list.mockClear();
    unmount();
    await tick(SECRET_POLL_MS * 3);
    expect(api.list).not.toHaveBeenCalled();
  });

  it.each([
    ['a step event of the turn', { activity: 1 }],
    ['a new task', { tasks: ['T1', 'T2'] }],
    ['the task ending', { pending: ['T1'] }],
    ['the reply', { turns: [{ id: 'R', role: 'agent' as const, text: 'hi' }] }],
  ])('fetches again on %s, a throttle step later', async (_name, change) => {
    const api = client([]);
    const { update } = setup(api, { tasks: ['T1'] });
    await flush();
    api.list.mockClear();
    await update({ tasks: ['T1'], ...change });
    expect(api.list).not.toHaveBeenCalled();
    await tick(SECRET_THROTTLE_MS);
    expect(api.list).toHaveBeenCalledTimes(1);
  });

  it('reads at once on mount', () => {
    const api = client([]);
    setup(api, { tasks: ['T1'] });
    expect(api.list).toHaveBeenCalledTimes(1);
  });

  it('reads once for several updates within a throttle step, and shows the last state', async () => {
    const api = client([ROW, OTHER]);
    const { result, update } = setup(api, { tasks: ['T1'] });
    await flush();
    api.list.mockClear();
    await update({ tasks: ['T1'], activity: 1 });
    await tick(SECRET_THROTTLE_MS / 2);
    await update({ tasks: ['T1'], activity: 2 });
    await update({ tasks: ['T1', 'T2'], activity: 3 });
    await tick(SECRET_THROTTLE_MS / 2);
    expect(api.list).toHaveBeenCalledTimes(1);
    expect(result.current.requests).toEqual([ROW, OTHER]);
  });

  it('keeps reading about once a step during a steady stream of events', async () => {
    const api = client([]);
    const { update } = setup(api, { tasks: ['T1'] });
    await flush();
    api.list.mockClear();
    const gap = SECRET_THROTTLE_MS / 5;
    const steps = 5;
    for (let activity = 1; activity <= steps * 5; activity += 1) {
      await update({ tasks: ['T1'], activity });
      await tick(gap);
    }
    expect(api.list).toHaveBeenCalledTimes(steps);
  });

  it('does not read after unmount when a throttled read is pending', async () => {
    const api = client([]);
    const { update, unmount } = setup(api, { tasks: ['T1'] });
    await flush();
    api.list.mockClear();
    await update({ tasks: ['T1'], activity: 1 });
    unmount();
    await tick(SECRET_THROTTLE_MS * 2);
    expect(api.list).not.toHaveBeenCalled();
  });

  it('keeps a saved row on show after it leaves the pending list', async () => {
    const api = client();
    const { result } = setup(api, { tasks: ['T1'] });
    await flush();
    api.list.mockResolvedValue([]);
    await act(async () => result.current.markSaved(ROW));
    expect(result.current.requests).toEqual([]);
    expect(result.current.saved).toEqual([ROW]);
    await act(async () => result.current.forget(ROW.id));
    expect(result.current.saved).toEqual([]);
  });

  it('does not show a saved row as pending while the list still has it', async () => {
    const api = client();
    const { result } = setup(api, { tasks: ['T1'] });
    await flush();
    await act(async () => result.current.markSaved(ROW));
    expect(result.current.requests).toEqual([]);
  });

  it('applies only the latest of overlapping lists', async () => {
    const api = client([]);
    const { result, update } = setup(api, { tasks: ['T1'] });
    await flush();
    const answers: Array<(rows: SecretSummary[]) => void> = [];
    api.list.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    await update({ tasks: ['T1'], activity: 1 });
    await tick(SECRET_THROTTLE_MS);
    await update({ tasks: ['T1'], activity: 2 });
    await tick(SECRET_THROTTLE_MS);
    expect(answers).toHaveLength(2);
    await act(async () => answers[1]?.([]));
    await act(async () => answers[0]?.([ROW]));
    expect(result.current.requests).toEqual([]);
  });

  it('signs out when the session ended and keeps the rows on other failures', async () => {
    const api = client();
    const { result, update, onUnauthorized } = setup(api, { tasks: ['T1'] });
    await flush();
    api.list.mockRejectedValueOnce(new ApiError(503, 'unknown'));
    await update({ tasks: ['T1'], activity: 1 });
    await tick(SECRET_THROTTLE_MS);
    expect(api.list).toHaveBeenCalledTimes(2);
    expect(result.current.requests).toEqual([ROW]);
    expect(onUnauthorized).not.toHaveBeenCalled();
    api.list.mockRejectedValueOnce(new ApiError(401, 'unauthorized'));
    await update({ tasks: ['T1'], activity: 2 });
    await tick(SECRET_THROTTLE_MS);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });
});
