import { computerApi } from './computerApi';

const fetchMock = jest.fn();
const api = computerApi({ apiUrl: 'http://api', ingestionUrl: 'http://i', getToken: () => 'tok' });

function reply(status: number, body: unknown): void {
  fetchMock.mockResolvedValueOnce({ ok: status < 300, status, json: async () => body });
}

function lastCall(): [string, RequestInit] {
  return fetchMock.mock.calls[0] as [string, RequestInit];
}

beforeEach(() => {
  fetchMock.mockReset();
  (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;
});

describe('package calls', () => {
  it('GETs the packages and parses them', async () => {
    const packages = {
      approved: [{ name: 'jq', approvedAt: '2026-01-01T00:00:00Z' }],
      offer: null,
      shared: true,
      autoReinstall: true,
    };
    reply(200, packages);
    await expect(api.listPackages('a/1')).resolves.toEqual(packages);
    expect(lastCall()[0]).toBe('http://api/v1/agents/a%2F1/computer/packages');
  });

  it('POSTs the answer to the offer and parses the result', async () => {
    reply(202, { status: 'installing' });
    const answer = { reinstall: ['jq'], forget: ['curl'] };
    await expect(api.answerOffer('a', 'o 1', answer)).resolves.toEqual({ status: 'installing' });
    const [url, init] = lastCall();
    expect(url).toBe('http://api/v1/agents/a/computer/packages/offers/o%201');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual(answer);
  });

  it('PUTs the auto-reinstall setting and parses the reply', async () => {
    reply(200, { autoReinstall: false });
    await expect(api.setPackageSettings('a/1', false)).resolves.toEqual({ autoReinstall: false });
    const [url, init] = lastCall();
    expect(url).toBe('http://api/v1/agents/a%2F1/computer/package-settings');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body as string)).toEqual({ autoReinstall: false });
  });

  it('rejects a package-settings reply that is not the settings', async () => {
    reply(200, { autoReinstall: 'yes' });
    await expect(api.setPackageSettings('a', true)).rejects.toThrow();
  });

  it('rejects an answer to a decided offer with the 409', async () => {
    reply(409, { code: 'conflict' });
    await expect(api.answerOffer('a', 'o', { reinstall: [], forget: [] })).rejects.toMatchObject({
      status: 409,
    });
  });

  it('DELETEs an approved package and treats 404 as already gone', async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, status: 204, json: async () => undefined });
    await expect(api.forgetPackage('a', 'jq')).resolves.toBeUndefined();
    expect(lastCall()[0]).toBe('http://api/v1/agents/a/computer/packages/jq');
    expect(lastCall()[1].method).toBe('DELETE');
    reply(404, { code: 'not_found' });
    await expect(api.forgetPackage('a', 'jq')).resolves.toBeUndefined();
    reply(503, { code: 'unavailable' });
    await expect(api.forgetPackage('a', 'jq')).rejects.toMatchObject({ status: 503 });
  });
});
