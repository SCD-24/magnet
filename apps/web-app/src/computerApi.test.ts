import { ApiError } from './api';
import { computerApi, computerStreamTarget, sharedComputerApi } from './computerApi';
import { savedFixture, settingsFixture } from './computer/computerFixtures';

const fetchMock = jest.fn();
const config = { apiUrl: 'http://api', ingestionUrl: 'http://i', getToken: () => 'tok' };
const api = computerApi(config);
const shared = sharedComputerApi(config);
const packagesBody = { approved: [], offer: null, shared: true, autoReinstall: false };

function lastCall(): { url: string; method: string | undefined; body: unknown } {
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  return {
    url,
    method: init.method,
    body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
  };
}

function reply(status: number, body: unknown): void {
  fetchMock.mockResolvedValueOnce({ ok: status < 300, status, json: async () => body });
}

beforeEach(() => {
  fetchMock.mockReset();
  (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;
});

describe('getComputerStatus', () => {
  it('GETs the status with the bearer token and parses it', async () => {
    reply(200, { state: 'waking', eta_seconds: 12, lock_version: 3 });
    await expect(api.getComputerStatus('a/1')).resolves.toEqual({
      state: 'waking',
      eta_seconds: 12,
      lock_version: 3,
    });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://api/v1/agents/a%2F1/computer');
    expect(init.method).toBe('GET');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok');
  });

  it('rejects a body that does not match the contract', async () => {
    reply(200, { state: 'dancing' });
    await expect(api.getComputerStatus('a')).rejects.toThrow();
  });

  it('rejects with an ApiError on a failure status', async () => {
    reply(404, { code: 'not_found' });
    await expect(api.getComputerStatus('a')).rejects.toMatchObject({ status: 404 });
    reply(503, { code: 'computer_unavailable' });
    const error = (await api.getComputerStatus('a').catch((e: unknown) => e)) as ApiError;
    expect(error).toBeInstanceOf(ApiError);
    expect(error.reason).toBe('computer_unavailable');
  });
});

describe('createViewTicket', () => {
  it('POSTs to view-ticket and parses the ticket', async () => {
    reply(200, { ticket: 't1', expires_in: 60 });
    await expect(api.createViewTicket('a')).resolves.toEqual({ ticket: 't1', expires_in: 60 });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://api/v1/agents/a/computer/view-ticket');
    expect(init.method).toBe('POST');
  });

  it('keeps the server reason of a 409', async () => {
    reply(409, { code: 'computer_not_ready' });
    await expect(api.createViewTicket('a')).rejects.toMatchObject({
      status: 409,
      reason: 'computer_not_ready',
    });
  });

  it('rejects as unauthorized without a token', async () => {
    const anon = computerApi({ apiUrl: 'http://api', ingestionUrl: 'x', getToken: () => null });
    await expect(anon.createViewTicket('a')).rejects.toMatchObject({ code: 'unauthorized' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('setControl', () => {
  it('POSTs the action and the lock version to control and parses the lock', async () => {
    const lock = { lock: 'user', lock_version: 2, control_requested: false, expires_at: 900 };
    reply(200, lock);
    await expect(api.setControl('a/1', { action: 'take_over', lock_version: 1 })).resolves.toEqual(
      lock,
    );
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://api/v1/agents/a%2F1/computer/control');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ action: 'take_over', lock_version: 1 });
  });

  it('keeps the current lock of a 409 in the error body', async () => {
    const current = { lock: 'user', lock_version: 5, control_requested: false, expires_at: 0 };
    reply(409, { code: 'lock_conflict', message: 'reload', current });
    const error = (await api
      .setControl('a', { action: 'hand_back', lock_version: 1 })
      .catch((e: unknown) => e)) as ApiError;
    expect(error).toMatchObject({ status: 409, reason: 'lock_conflict' });
    expect((error.body as { current: unknown }).current).toEqual(current);
  });

  it('rejects a response that does not match the contract', async () => {
    reply(200, { lock: 'nobody' });
    await expect(api.setControl('a', { action: 'hand_back', lock_version: 0 })).rejects.toThrow();
  });
});

describe('getComputerSettings', () => {
  it('GETs the settings and parses them', async () => {
    const settings = settingsFixture({ isolated: true, version: 2, vcpus: 4, agents_on_vm: 1 });
    reply(200, settings);
    await expect(api.getComputerSettings('a/1')).resolves.toEqual(settings);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://api/v1/agents/a%2F1/computer/settings');
    expect(init.method).toBe('GET');
  });

  it('rejects a body that does not match the contract', async () => {
    reply(200, { isolated: 'yes' });
    await expect(api.getComputerSettings('a')).rejects.toThrow();
  });

  it('rejects with an ApiError on a failure status', async () => {
    reply(404, { code: 'not_found' });
    await expect(api.getComputerSettings('a')).rejects.toMatchObject({ status: 404 });
  });
});

describe('putComputerSettings', () => {
  const request = { isolated: true, shared_enabled: true, expected_version: 1 };

  it('PUTs the settings with the expected version and parses the saved settings', async () => {
    const saved = savedFixture({ isolated: true, shared_enabled: true, version: 2 });
    reply(200, saved);
    await expect(api.putComputerSettings('a', request)).resolves.toEqual(saved);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://api/v1/agents/a/computer/settings');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body as string)).toEqual(request);
  });

  it('keeps the stored settings of a 409 in the error body', async () => {
    const settings = settingsFixture({ shared_enabled: true, version: 4 });
    reply(409, { code: 'version_conflict', message: 'reload', settings });
    const error = (await api
      .putComputerSettings('a', request)
      .catch((e: unknown) => e)) as ApiError;
    expect(error).toMatchObject({ status: 409, reason: 'version_conflict' });
    expect((error.body as { settings: unknown }).settings).toEqual(settings);
  });

  it('rejects a response that does not match the contract', async () => {
    reply(200, { isolated: true, shared_enabled: true, version: 2 });
    await expect(api.putComputerSettings('a', request)).rejects.toThrow();
  });
});

describe('restartComputer', () => {
  it('POSTs the confirmation and parses the new state', async () => {
    const body = { vm_id: 'vm1', state: 'STARTING', version: 3 };
    reply(200, body);
    await expect(api.restartComputer('a', { confirm_stop_programs: true })).resolves.toEqual(body);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://api/v1/agents/a/computer/restart');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ confirm_stop_programs: true });
  });

  it('rejects with the refusal code of a 409', async () => {
    reply(409, { code: 'restart_input_held', message: 'held' });
    await expect(api.restartComputer('a', { confirm_stop_programs: false })).rejects.toMatchObject({
      status: 409,
      reason: 'restart_input_held',
    });
  });
});

describe('restartComputer reset_system_disk', () => {
  const restarted = { vm_id: 'vm1', state: 'STARTING', version: 3 };

  it('sends reset_system_disk only when asked', async () => {
    reply(200, restarted);
    await api.restartComputer('a', { confirm_stop_programs: false, reset_system_disk: true });
    expect(lastCall().body).toEqual({ confirm_stop_programs: false, reset_system_disk: true });
  });
});

describe('sharedComputerApi', () => {
  it('GETs the shared computer status and parses it', async () => {
    const status = {
      exists: true,
      vm_id: 'vm1',
      state: 'RUNNING',
      version: 2,
      agents: [{ id: 'a1', handle: 'ada', name: 'Ada' }],
      programs_running: false,
      root_agents: [],
    };
    reply(200, status);
    await expect(shared.getSharedComputer()).resolves.toEqual(status);
    expect(lastCall()).toMatchObject({ url: 'http://api/v1/computer', method: 'GET' });
  });

  it('rejects a status that does not match the contract', async () => {
    reply(200, { exists: 'yes' });
    await expect(shared.getSharedComputer()).rejects.toThrow();
  });

  it('POSTs the restart body and parses the new state', async () => {
    const body = { vm_id: 'vm1', state: 'STARTING', version: 3 };
    reply(200, body);
    await expect(
      shared.restartComputer({ confirm_stop_programs: true, reset_system_disk: true }),
    ).resolves.toEqual(body);
    expect(lastCall()).toEqual({
      url: 'http://api/v1/computer/restart',
      method: 'POST',
      body: { confirm_stop_programs: true, reset_system_disk: true },
    });
  });

  it('rejects with the refusal code of a 409', async () => {
    reply(409, { code: 'restart_programs_running', message: 'programs' });
    await expect(shared.restartComputer({})).rejects.toMatchObject({
      status: 409,
      reason: 'restart_programs_running',
    });
  });

  it('GETs the packages', async () => {
    reply(200, packagesBody);
    await expect(shared.listPackages()).resolves.toEqual(packagesBody);
    expect(lastCall()).toMatchObject({ url: 'http://api/v1/computer/packages', method: 'GET' });
  });

  it('POSTs the answer to an offer', async () => {
    const answer = { reinstall: ['vim'], forget: [] };
    reply(202, { status: 'installing' });
    await expect(shared.answerOffer('o/1', answer)).resolves.toEqual({ status: 'installing' });
    expect(lastCall()).toEqual({
      url: 'http://api/v1/computer/packages/offers/o%2F1',
      method: 'POST',
      body: answer,
    });
  });

  it('DELETEs a package and treats a 404 as done', async () => {
    reply(204, undefined);
    await shared.forgetPackage('vim/x');
    expect(lastCall()).toMatchObject({
      url: 'http://api/v1/computer/packages/vim%2Fx',
      method: 'DELETE',
    });
    reply(404, { code: 'not_found' });
    await expect(shared.forgetPackage('vim')).resolves.toBeUndefined();
  });

  it('PUTs the reinstall switch', async () => {
    reply(200, { autoReinstall: true });
    await expect(shared.setPackageSettings(true)).resolves.toEqual({ autoReinstall: true });
    expect(lastCall()).toEqual({
      url: 'http://api/v1/computer/package-settings',
      method: 'PUT',
      body: { autoReinstall: true },
    });
  });
});

describe('computerStreamTarget', () => {
  it('puts the ticket and agent in the query and the bearer in a subprotocol', () => {
    expect(computerStreamTarget('ws://h/v1/computer/stream', 'ag 1', 't+/', 'tok')).toEqual({
      url: 'ws://h/v1/computer/stream?ticket=t%2B%2F&agent=ag+1',
      protocols: ['binary', 'bearer.tok'],
    });
  });
});

describe('wakes', () => {
  const wake = {
    id: 'w1',
    agent_id: 'a1',
    kind: 'timer',
    program_name: '',
    note: 'check',
    deadline_at: 1,
    created_at: 0,
  };

  it('GETs the agent’s pending wakes from the user-scoped route', async () => {
    reply(200, { wakes: [wake] });
    await expect(api.listWakes('a1')).resolves.toEqual([wake]);
    expect(lastCall()).toMatchObject({
      url: 'http://api/v1/computer/wakes?agent_id=a1',
      method: 'GET',
    });
  });

  it('keeps the hold of a due wake and reads a null hold', async () => {
    const hold = {
      task_id: 't1',
      task_status: 'queued',
      task_since: 5,
      held_secs: 9,
      stale: false,
    };
    reply(200, {
      wakes: [
        { ...wake, hold },
        { ...wake, id: 'w2', hold: null },
      ],
    });
    const listed = await api.listWakes('a1');
    expect(listed.map((w) => w.hold)).toEqual([hold, null]);
  });

  it('reads a hold without a stale flag as not stale', async () => {
    const hold = { task_id: 't1', task_status: 'queued', task_since: 5, held_secs: 9 };
    reply(200, { wakes: [{ ...wake, hold }] });
    const listed = await api.listWakes('a1');
    expect(listed[0]?.hold?.stale).toBe(false);
  });

  it('POSTs the cancel of one wake', async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, status: 204 });
    await api.cancelWake('w/1');
    expect(lastCall()).toMatchObject({
      url: 'http://api/v1/computer/wakes/w%2F1/cancel',
      method: 'POST',
    });
  });
});
