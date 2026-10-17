import { ApiError, createApi } from './api';

const fetchMock = jest.fn();
const api = createApi({ apiUrl: 'http://api', ingestionUrl: 'http://i', getToken: () => 'tok' });

const ROUTINE = {
  id: 'R1',
  agent_id: 'A1',
  name: 'Daily digest',
  kind: 'schedule',
  cron: '0 9 * * *',
  timezone: 'Europe/Paris',
  event_filter: null,
  prompt: 'Summarise',
  enabled: true,
  created_at: '2025-01-01T00:00:00Z',
  updated_at: '2025-01-01T00:00:00Z',
  version: 3,
  next_fire_at: '2025-06-09T07:00:00Z',
};
const RUN = {
  task_id: 'T1',
  status: 'completed',
  started_at: '2025-06-08T07:00:00Z',
  finished_at: '2025-06-08T07:01:00Z',
  skipped: false,
  reason: null,
  thread_id: 'TH1',
};

function reply(status: number, body?: unknown): void {
  fetchMock.mockResolvedValueOnce({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;
});

describe('listRoutines', () => {
  it('GETs the agent routines with paging and parses the page', async () => {
    reply(200, { routines: [ROUTINE], nextAfter: 'R0' });
    const page = await api.listRoutines('A 1', { after: 'R9', limit: 5 });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://api/v1/agents/A%201/routines?after=R9&limit=5');
    expect(init.method).toBe('GET');
    expect(init.headers.Authorization).toBe('Bearer tok');
    expect(page).toEqual({ routines: [ROUTINE], nextAfter: 'R0' });
  });

  it('sends no query string by default', async () => {
    reply(200, { routines: [], nextAfter: null });
    await api.listRoutines('A1');
    expect(fetchMock.mock.calls[0][0]).toBe('http://api/v1/agents/A1/routines');
  });

  it('rejects a malformed body', async () => {
    reply(200, { routines: [{ ...ROUTINE, version: 'x' }], nextAfter: null });
    await expect(api.listRoutines('A1')).rejects.toThrow();
  });

  it('maps 401 to an unauthorized ApiError', async () => {
    reply(401, { code: 'unauthorized' });
    await expect(api.listRoutines('A1')).rejects.toMatchObject({
      status: 401,
      code: 'unauthorized',
    });
  });
});

describe('listAllRoutines', () => {
  it('follows nextAfter to the last page', async () => {
    reply(200, { routines: [ROUTINE], nextAfter: 'R1' });
    reply(200, { routines: [{ ...ROUTINE, id: 'R0' }], nextAfter: null });
    const all = await api.listAllRoutines('A1');
    expect(all.map((r) => r.id)).toEqual(['R1', 'R0']);
    expect(fetchMock.mock.calls[0][0]).toBe('http://api/v1/agents/A1/routines?limit=200');
    expect(fetchMock.mock.calls[1][0]).toBe('http://api/v1/agents/A1/routines?after=R1&limit=200');
  });
});

describe('setRoutineEnabled', () => {
  it('PATCHes enabled and expected_version and parses the routine', async () => {
    reply(200, { ...ROUTINE, enabled: false, version: 4, next_fire_at: null });
    const routine = await api.setRoutineEnabled('R1', false, 3);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://api/v1/routines/R1');
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(init.body)).toEqual({ enabled: false, expected_version: 3 });
    expect(routine).toMatchObject({ enabled: false, version: 4, next_fire_at: null });
  });

  it('keeps the version_conflict body on a 409', async () => {
    const body = { code: 'version_conflict', message: 'stale' };
    reply(409, body);
    const error = await api.setRoutineEnabled('R1', true, 1).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 409, reason: 'version_conflict', body });
  });
});

describe('createRoutine', () => {
  const input = {
    name: 'Daily digest',
    prompt: 'Summarise',
    cron: '0 9 * * *',
    timezone: 'Europe/Paris',
    enabled: true,
  };

  it('POSTs a schedule routine to the agent and parses it', async () => {
    reply(201, ROUTINE);
    const routine = await api.createRoutine('A 1', input);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://api/v1/agents/A%201/routines');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ ...input, kind: 'schedule' });
    expect(routine.id).toBe('R1');
  });

  it('keeps the routine_limit reason on a 409', async () => {
    reply(409, { code: 'routine_limit', message: 'at most 20' });
    await expect(api.createRoutine('A1', input)).rejects.toMatchObject({
      status: 409,
      reason: 'routine_limit',
    });
  });
});

describe('updateRoutine', () => {
  it('PATCHes the changes with expected_version and parses the routine', async () => {
    reply(200, { ...ROUTINE, name: 'New', version: 4 });
    const routine = await api.updateRoutine('R1', { name: 'New', cron: '0 8 * * *' }, 3);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://api/v1/routines/R1');
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(init.body)).toEqual({ name: 'New', cron: '0 8 * * *', expected_version: 3 });
    expect(routine).toMatchObject({ name: 'New', version: 4 });
  });
});

describe('deleteRoutine', () => {
  it('DELETEs and resolves on 204', async () => {
    reply(204);
    await expect(api.deleteRoutine('R1')).resolves.toBeUndefined();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://api/v1/routines/R1');
    expect(init.method).toBe('DELETE');
  });

  it('rejects with not_found on 404', async () => {
    reply(404, { code: 'not_found' });
    await expect(api.deleteRoutine('R1')).rejects.toMatchObject({ status: 404, code: 'not_found' });
  });
});

describe('listRoutineRuns', () => {
  it('GETs the runs with paging and parses run and skipped rows', async () => {
    const skipped = {
      ...RUN,
      task_id: null,
      status: 'skipped',
      skipped: true,
      reason: 'overlap',
      thread_id: null,
      finished_at: null,
    };
    reply(200, { runs: [RUN, skipped], nextAfter: null });
    const page = await api.listRoutineRuns('R1', { limit: 20, after: 'T0' });
    expect(fetchMock.mock.calls[0][0]).toBe('http://api/v1/routines/R1/runs?after=T0&limit=20');
    expect(page.runs).toEqual([RUN, skipped]);
    expect(page.nextAfter).toBeNull();
  });
});
