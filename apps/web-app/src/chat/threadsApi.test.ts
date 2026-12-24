import { ZodError } from 'zod';
import { ApiError } from '../api';
import { ThreadStateConflictError, threadsApi } from './threadsApi';

const config = { apiUrl: 'http://api', ingestionUrl: 'http://i', getToken: () => 'tok' };
const api = threadsApi(config);
const fetchMock = jest.fn();
const realFetch = globalThis.fetch;

const THREAD = '01J0000000000000000000000T';
const AGENT = '01J0000000000000000000000A';
const STATE_AT = '2026-11-01T10:00:00Z';
const MESSAGE = '01J0000000000000000000000M';
const STATE = {
  thread_id: THREAD,
  agent_id: AGENT,
  title: 'Plan',
  archived_at: null,
  goal: null,
  parent_thread_id: null,
  parent_cutoff_at: null,
  version: 1,
};

function reply(status: number, body: unknown): void {
  fetchMock.mockResolvedValueOnce({ ok: status < 300, status, json: async () => body });
}

beforeEach(() => {
  fetchMock.mockReset();
  globalThis.fetch = fetchMock;
});

afterAll(() => {
  globalThis.fetch = realFetch;
});

describe('threadsApi', () => {
  it('reads the stored state', async () => {
    reply(200, STATE);
    await expect(api.getThreadState(THREAD)).resolves.toEqual(STATE);
    expect(fetchMock.mock.calls[0][0]).toBe(`http://api/v1/threads/${THREAD}/state`);
  });

  it('patches the title and sends the expected version', async () => {
    reply(200, { ...STATE, title: 'Renamed', version: 2 });
    const saved = await api.patchThread(THREAD, { title: 'Renamed', expected_version: 1 });
    expect(saved).toMatchObject({ title: 'Renamed', version: 2 });
    const [url, init] = fetchMock.mock.calls[0];
    expect([url, init.method, JSON.parse(init.body)]).toEqual([
      `http://api/v1/threads/${THREAD}`,
      'PATCH',
      { title: 'Renamed', expected_version: 1 },
    ]);
  });

  it('answers a stale patch with the current state', async () => {
    const current = { ...STATE, goal: 'Ship it', version: 4 };
    reply(409, { code: 'version_conflict', message: 'thread state changed', state: current });
    const error = await api
      .patchThread(THREAD, { goal: 'Ship', expected_version: 1 })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ThreadStateConflictError);
    expect(error).toMatchObject({ state: current });
  });

  it('keeps other 409 refusals as ApiErrors with their reason', async () => {
    reply(409, { code: 'thread_archived', message: 'thread is archived' });
    const error = await api
      .patchThread(THREAD, { archived: false, expected_version: 0 })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 409, reason: 'thread_archived' });
  });

  it('refuses a patch that breaks the contract without calling the API', async () => {
    await expect(api.patchThread(THREAD, { title: '', expected_version: 0 })).rejects.toThrow(
      ZodError,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('forks at a message and returns the new thread id', async () => {
    reply(201, { threadId: '01J0000000000000000000000F' });
    const forked = await api.forkThread(THREAD, { agentId: AGENT, atMessageId: MESSAGE });
    expect(forked).toEqual({ threadId: '01J0000000000000000000000F' });
    const [url, init] = fetchMock.mock.calls[0];
    expect([url, init.method, JSON.parse(init.body)]).toEqual([
      `http://api/v1/threads/${THREAD}:fork`,
      'POST',
      { agentId: AGENT, atMessageId: MESSAGE },
    ]);
  });

  it('compacts a 1:1 thread with an empty body', async () => {
    reply(202, { threadId: THREAD, agentId: AGENT });
    await expect(api.compactThread(THREAD)).resolves.toEqual({ threadId: THREAD, agentId: AGENT });
    const [url, init] = fetchMock.mock.calls[0];
    expect([url, init.method, init.body]).toEqual([
      `http://api/v1/threads/${THREAD}:compact`,
      'POST',
      '{}',
    ]);
  });

  it('compacts a room with no agent named, and with a named member', async () => {
    reply(202, { threadId: THREAD, agentId: null });
    await expect(api.compactThread(THREAD)).resolves.toEqual({ threadId: THREAD, agentId: null });
    reply(202, { threadId: THREAD, agentId: AGENT });
    await api.compactThread(THREAD, AGENT);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ agentId: AGENT });
  });

  it('reads the context usage of the newest model call', async () => {
    const usage = {
      inputTokens: 12000,
      contextWindow: 200000,
      model: 'claude-x',
      at: '2026-11-01T10:00:00Z',
      estimated: true,
    };
    reply(200, usage);
    await expect(api.getThreadContext(THREAD)).resolves.toEqual(usage);
    expect(fetchMock.mock.calls[0][0]).toBe(`http://api/v1/threads/${THREAD}/context`);
  });

  it('reads the decision records of a thread and rejects a body off the contract', async () => {
    const row = {
      id: 'D1',
      text: 'we use Postgres',
      source: 'agent',
      agentId: AGENT,
      createdAt: '2026-11-01T10:00:00Z',
      tainted: true,
    };
    reply(200, { decisions: [row] });
    await expect(api.getThreadDecisions(THREAD)).resolves.toEqual({ decisions: [row] });
    expect(fetchMock.mock.calls[0][0]).toBe(`http://api/v1/threads/${THREAD}/decisions`);
    expect(fetchMock.mock.calls[0][1].method ?? 'GET').toBe('GET');
    reply(200, { decisions: [{ ...row, tainted: false, text: '' }] });
    await expect(api.getThreadDecisions(THREAD)).rejects.toThrow();
  });

  it('reads a record whose tainted flag is missing or not a boolean as tainted', async () => {
    const row = { id: 'D1', text: 't', source: 'agent', agentId: AGENT, createdAt: STATE_AT };
    reply(200, { decisions: [row, { ...row, tainted: null }, { ...row, tainted: false }] });
    const { decisions } = await api.getThreadDecisions(THREAD);
    expect(decisions.map((d) => d.tainted)).toEqual([true, true, false]);
  });
});
