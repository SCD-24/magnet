import { act, renderHook } from '@testing-library/react';
import { ApiError } from '../api';
import { brainApi } from './brainApi';
import { BRAIN_PATH, useBrainRoute } from './useBrainRoute';

const HTTP_OK = 200;
const HTTP_NO_CONTENT = 204;
const HTTP_CONFLICT = 409;
const HTTP_UNAVAILABLE = 503;
const TOKEN = 'tok';
const BASE = 'http://api/v1/me/brain';
const AGENT_ID = '01J00000000000000000000001';
const LESSON_ID = '01J00000000000000000000002';

const fetchMock = jest.fn();

function reply(status: number, body?: unknown): void {
  fetchMock.mockResolvedValueOnce({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });
}

function call(index = 0): { url: string; method: string; body: unknown } {
  const [url, init] = fetchMock.mock.calls[index];
  expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  return { url, method: init.method, body: init.body && JSON.parse(init.body) };
}

const config = { apiUrl: 'http://api', ingestionUrl: 'http://i', getToken: () => TOKEN };
const api = brainApi(config);

const lesson = {
  id: LESSON_ID,
  group: { kind: 'tool', name: 'shell' },
  template: 'Check the path first.',
  worked: 2,
  failed: 0,
  tasks_seen: 2,
  last_used: null,
  state: 'active',
  pinned: false,
  paused: false,
  version: 3,
  provenance: {
    task_count: 2,
    first_seen: '2026-11-01T10:00:00Z',
    last_seen: '2026-11-06T10:00:00Z',
    clean_evidence: true,
    taint_only: false,
  },
};
const totals = { group: lesson.group, lesson_count: 1, worked: 2, failed: 0, paused: false };
const modeSetting = { agent_id: null, mode: 'shadow' };
const stats = {
  lessons_by_state: { candidate: 1, active: 2, strong: 0, archived: 0, deleted: 0 },
  shadow_would_have_served: 3,
  recoveries_scored: 4,
  matched_own_recovery: 2,
  failures_avoided: 4,
  time_saved_ms: 3_900_000,
  lesson_tasks: 40,
  health: {
    with_lesson_tasks: 40,
    with_lesson_bad: 2,
    without_lesson_tasks: 60,
    without_lesson_bad: 9,
  },
};

beforeEach(() => {
  fetchMock.mockReset();
  (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;
});

describe('brainApi lessons', () => {
  it('lists lessons with the query and reads one lesson', async () => {
    reply(HTTP_OK, { groups: [totals], lessons: [lesson] });
    reply(HTTP_OK, { lesson, task_ids: ['01J00000000000000000000003'] });
    await expect(api.listLessons()).resolves.toEqual({ groups: [totals], lessons: [lesson] });
    await expect(api.getLesson(LESSON_ID)).resolves.toEqual({
      lesson,
      task_ids: ['01J00000000000000000000003'],
    });
    expect([call(0), call(1)]).toEqual([
      { url: `${BASE}/lessons`, method: 'GET', body: undefined },
      { url: `${BASE}/lessons/${LESSON_ID}`, method: 'GET', body: undefined },
    ]);
  });

  it('sends the list filters as query parameters', async () => {
    reply(HTTP_OK, { groups: [], lessons: [] });
    await api.listLessons({ groupBy: 'program', includeArchived: true });
    expect(call(0).url).toBe(`${BASE}/lessons?group_by=program&include_archived=true`);
  });

  it('pins without a body by default and sends pinned when given', async () => {
    reply(HTTP_OK, { ...lesson, pinned: true });
    reply(HTTP_OK, lesson);
    await expect(api.pinLesson(LESSON_ID)).resolves.toEqual({ ...lesson, pinned: true });
    await api.pinLesson(LESSON_ID, false);
    expect([call(0), call(1)]).toEqual([
      { url: `${BASE}/lessons/${LESSON_ID}/pin`, method: 'POST', body: undefined },
      { url: `${BASE}/lessons/${LESSON_ID}/pin`, method: 'POST', body: { pinned: false } },
    ]);
  });

  it('edits the text with the version it saw, then deletes', async () => {
    const edit = { user_text: 'Use the full path.', expected_version: 3 };
    reply(HTTP_OK, { ...lesson, version: 4 });
    reply(HTTP_NO_CONTENT);
    await expect(api.editLesson(LESSON_ID, edit)).resolves.toEqual({ ...lesson, version: 4 });
    await expect(api.deleteLesson(LESSON_ID)).resolves.toBeUndefined();
    expect([call(0), call(1)]).toEqual([
      { url: `${BASE}/lessons/${LESSON_ID}`, method: 'PATCH', body: edit },
      { url: `${BASE}/lessons/${LESSON_ID}`, method: 'DELETE', body: undefined },
    ]);
  });

  it('pauses and deletes a group, encoding its name', async () => {
    const group = { kind: 'program', name: 'a/b c' } as const;
    reply(HTTP_OK, { paused: true });
    reply(HTTP_OK, { paused: false });
    await expect(api.pauseGroup(group)).resolves.toEqual({ paused: true });
    await expect(api.deleteGroup(group)).resolves.toEqual({ paused: false });
    expect([call(0), call(1)]).toEqual([
      { url: `${BASE}/groups/program/a%2Fb%20c/pause`, method: 'POST', body: undefined },
      { url: `${BASE}/groups/program/a%2Fb%20c/delete`, method: 'POST', body: undefined },
    ]);
  });

  it('rejects a group answer that fails the contract', async () => {
    reply(HTTP_OK, { paused: 'yes' });
    await expect(api.pauseGroup({ kind: 'tool', name: 'git' })).rejects.toThrow();
  });

  it('rejects a list body that fails the contract', async () => {
    reply(HTTP_OK, { groups: [], lessons: [{ id: 'x' }] });
    await expect(api.listLessons()).rejects.toThrow();
  });
});

describe('brainApi modes, start-over and stats', () => {
  it('reads and sets the user and agent modes', async () => {
    const agentSetting = { agent_id: AGENT_ID, mode: 'on' };
    reply(HTTP_OK, modeSetting);
    reply(HTTP_OK, { ...modeSetting, mode: 'off' });
    reply(HTTP_OK, agentSetting);
    reply(HTTP_OK, agentSetting);
    await expect(api.getMode()).resolves.toEqual(modeSetting);
    await expect(api.setMode('off')).resolves.toEqual({ ...modeSetting, mode: 'off' });
    await expect(api.getAgentMode(AGENT_ID)).resolves.toEqual(agentSetting);
    await expect(api.setAgentMode(AGENT_ID, 'on')).resolves.toEqual(agentSetting);
    expect([call(0), call(1), call(2), call(3)]).toEqual([
      { url: `${BASE}/mode`, method: 'GET', body: undefined },
      { url: `${BASE}/mode`, method: 'PUT', body: { mode: 'off' } },
      { url: `http://api/v1/agents/${AGENT_ID}/brain/mode`, method: 'GET', body: undefined },
      {
        url: `http://api/v1/agents/${AGENT_ID}/brain/mode`,
        method: 'PUT',
        body: { mode: 'on' },
      },
    ]);
  });

  it('starts over with the confirmation flag and reads stats', async () => {
    reply(HTTP_NO_CONTENT);
    reply(HTTP_OK, stats);
    await expect(api.startOver(true)).resolves.toBeUndefined();
    await expect(api.stats()).resolves.toEqual(stats);
    expect([call(0), call(1)]).toEqual([
      {
        url: `${BASE}/start-over`,
        method: 'POST',
        body: { confirm_clear_deleted: true },
      },
      { url: `${BASE}/stats`, method: 'GET', body: undefined },
    ]);
  });
});

describe('brainApi thresholds', () => {
  const threshold = {
    name: 'strongRuns',
    value: 5,
    floor: 4,
    ceiling: 12,
    locked: true,
    default_value: 5,
    reason: 'locked by you',
    updated_at: null,
  };

  it('reads, locks, unlocks and lists the changes', async () => {
    reply(HTTP_OK, { thresholds: [threshold] });
    reply(HTTP_OK, threshold);
    reply(HTTP_OK, threshold);
    reply(HTTP_OK, threshold);
    reply(HTTP_OK, { changes: [] });
    await expect(api.thresholds()).resolves.toEqual({ thresholds: [threshold] });
    await expect(api.lockThreshold('strongRuns', 6)).resolves.toEqual(threshold);
    await expect(api.lockThreshold('strongRuns')).resolves.toEqual(threshold);
    await expect(api.unlockThreshold('strongRuns')).resolves.toEqual(threshold);
    await expect(api.thresholdChanges(20)).resolves.toEqual({ changes: [] });
    expect([call(0), call(1), call(2), call(3), call(4)]).toEqual([
      { url: `${BASE}/thresholds`, method: 'GET', body: undefined },
      { url: `${BASE}/thresholds/strongRuns/lock`, method: 'POST', body: { value: 6 } },
      { url: `${BASE}/thresholds/strongRuns/lock`, method: 'POST', body: undefined },
      { url: `${BASE}/thresholds/strongRuns/unlock`, method: 'POST', body: undefined },
      { url: `${BASE}/thresholds/changes?limit=20`, method: 'GET', body: undefined },
    ]);
  });
});

describe('brainApi errors', () => {
  const calls: [string, () => Promise<unknown>][] = [
    ['listLessons', () => api.listLessons()],
    ['getLesson', () => api.getLesson(LESSON_ID)],
    ['pinLesson', () => api.pinLesson(LESSON_ID)],
    ['editLesson', () => api.editLesson(LESSON_ID, { user_text: 'x', expected_version: 1 })],
    ['deleteLesson', () => api.deleteLesson(LESSON_ID)],
    ['pauseGroup', () => api.pauseGroup({ kind: 'tool', name: 'shell' })],
    ['deleteGroup', () => api.deleteGroup({ kind: 'tool', name: 'shell' })],
    ['getMode', () => api.getMode()],
    ['setMode', () => api.setMode('on')],
    ['getAgentMode', () => api.getAgentMode(AGENT_ID)],
    ['setAgentMode', () => api.setAgentMode(AGENT_ID, 'on')],
    ['startOver', () => api.startOver(false)],
    ['stats', () => api.stats()],
    ['thresholds', () => api.thresholds()],
    ['lockThreshold', () => api.lockThreshold('strongRuns', 5)],
    ['unlockThreshold', () => api.unlockThreshold('strongRuns')],
    ['thresholdChanges', () => api.thresholdChanges(10)],
  ];

  it.each(calls)('%s maps a 409 to a conflict with the server reason', async (_name, run) => {
    reply(HTTP_CONFLICT, { code: 'version_conflict' });
    const error = await run().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      status: HTTP_CONFLICT,
      code: 'conflict',
      reason: 'version_conflict',
    });
  });

  it('maps a 503 to an unknown failure that keeps the server reason', async () => {
    reply(HTTP_UNAVAILABLE, { code: 'brain_unavailable' });
    const error = await api.stats().catch((e: unknown) => e);
    expect(error).toMatchObject({
      status: HTTP_UNAVAILABLE,
      code: 'unknown',
      reason: 'brain_unavailable',
    });
  });
});

describe('useBrainRoute', () => {
  afterEach(() => {
    window.history.replaceState({}, '', '/');
  });

  it('is open on /brain when enabled, and closed when not', () => {
    window.history.replaceState({}, '', BRAIN_PATH);
    expect(renderHook(() => useBrainRoute(true)).result.current.open).toBe(true);
    expect(renderHook(() => useBrainRoute(false)).result.current.open).toBe(false);
  });

  it('show and hide move the address bar', () => {
    const { result } = renderHook(() => useBrainRoute(true));
    act(() => result.current.show());
    expect([window.location.pathname, result.current.open]).toEqual([BRAIN_PATH, true]);
    act(() => result.current.hide());
    expect([window.location.pathname, result.current.open]).toEqual(['/', false]);
  });

  it('follows the history on popstate', () => {
    const { result } = renderHook(() => useBrainRoute(true));
    act(() => {
      window.history.pushState({}, '', BRAIN_PATH);
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(result.current.open).toBe(true);
  });
});
