import { adminApi } from './adminApi';

describe('adminApi.listFeedback', () => {
  it('reads one page of 20, before the cursor when there is one', async () => {
    const body = { reports: [], nextBefore: null };
    const fetchMock = jest
      .fn()
      .mockResolvedValue({ ok: true, status: 200, json: async () => body });
    const real = globalThis.fetch;
    globalThis.fetch = fetchMock;
    const api = adminApi({ apiUrl: 'http://api', ingestionUrl: 'http://i', getToken: () => 't' });
    try {
      await expect(api.listFeedback()).resolves.toEqual(body);
      await api.listFeedback('C1');
    } finally {
      globalThis.fetch = real;
    }
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'http://api/v1/admin/feedback?limit=20',
      'http://api/v1/admin/feedback?limit=20&before=C1',
    ]);
  });
});
