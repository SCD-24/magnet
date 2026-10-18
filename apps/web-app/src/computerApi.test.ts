import { ApiError } from './api';
import { computerApi, computerStreamTarget } from './computerApi';

const fetchMock = jest.fn();
const api = computerApi({ apiUrl: 'http://api', ingestionUrl: 'http://i', getToken: () => 'tok' });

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

describe('computerStreamTarget', () => {
  it('puts the ticket and agent in the query and the bearer in a subprotocol', () => {
    expect(computerStreamTarget('ws://h/v1/computer/stream', 'ag 1', 't+/', 'tok')).toEqual({
      url: 'ws://h/v1/computer/stream?ticket=t%2B%2F&agent=ag+1',
      protocols: ['binary', 'bearer.tok'],
    });
  });
});
