import { send } from './api';

function mockRes(status: number, body: unknown) {
  const res = {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
    clone: () => res,
  };
  return res as unknown as Response;
}

describe('send with silent 401 token renewal', () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('renews once and retries when a request gets a plain 401', async () => {
    let token = 'expired';
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(mockRes(401, { code: 'unauthorized' }))
      .mockResolvedValueOnce(mockRes(200, { ok: true }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const renew = jest.fn(async () => {
      token = 'fresh';
      return 'renewed' as const;
    });

    const out = await send<{ ok: boolean }>(
      { apiUrl: 'https://api.test', ingestionUrl: 'https://ev.test', getToken: () => token, renew },
      'https://api.test/v1/me',
    );
    expect(out).toEqual({ ok: true });
    expect(renew).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]?.[1]?.headers).toMatchObject({ Authorization: 'Bearer fresh' });
  });

  it('does not renew on 401 step_up_required', async () => {
    const fetchMock = jest.fn().mockResolvedValueOnce(mockRes(401, { code: 'step_up_required' }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const renew = jest.fn(async () => 'renewed' as const);

    await expect(
      send(
        {
          apiUrl: 'https://api.test',
          ingestionUrl: 'https://ev.test',
          getToken: () => 'tok',
          renew,
        },
        'https://api.test/v1/channel-links/confirm',
        { code: '1234' },
      ),
    ).rejects.toMatchObject({ code: 'step_up_required' });
    expect(renew).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
