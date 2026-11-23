import { ApiError } from './api';
import { gateApi } from './gateApi';

const API = 'https://api.test';

function client() {
  const fetchMock = jest.fn<Promise<unknown>, [string, RequestInit]>(() =>
    Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) }),
  );
  global.fetch = fetchMock as unknown as typeof fetch;
  const gate = gateApi({ apiUrl: API, ingestionUrl: '', getToken: () => 'tok' });
  const last = () => {
    const [url, init] = fetchMock.mock.calls[fetchMock.mock.calls.length - 1];
    return { url, method: init.method, body: init.body && JSON.parse(init.body as string) };
  };
  return { gate, last };
}

/** A client whose every call answers `status` with `body`. */
function answering(status: number, body: unknown) {
  global.fetch = jest.fn(() =>
    Promise.resolve({ ok: status < 300, status, json: () => Promise.resolve(body) }),
  ) as unknown as typeof fetch;
  return gateApi({ apiUrl: API, ingestionUrl: '', getToken: () => 'tok' });
}

describe('gateApi', () => {
  it.each([
    ['status', (g) => g.status(), 'GET', '/status', undefined],
    ['outbound', (g) => g.outbound(), 'GET', '/outbound', undefined],
    ['skip-all', (g) => g.setSkipAll(true), 'PUT', '/skip-all', { enabled: true }],
    [
      'agent skip-all',
      (g) => g.setAgentSkipAll('A', true),
      'PUT',
      '/agents/A/skip-all',
      { enabled: true },
    ],
    ['override', (g) => g.setOverride('A', false), 'PUT', '/agents/A/override', { enabled: false }],
    ['add allow', (g) => g.addAllow('h'), 'POST', '/allowlist', { host: 'h' }],
    ['remove allow', (g) => g.removeAllow('e'), 'DELETE', '/allowlist/e', undefined],
    [
      'bundle from template',
      (g) => g.addBundleFromTemplate('web-reach'),
      'POST',
      '/bundles/from-template',
      { template: 'web-reach' },
    ],
    [
      'edit bundle',
      (g) => g.editBundle('b', 'n', ['h']),
      'PUT',
      '/bundles/b',
      { name: 'n', hosts: ['h'] },
    ],
    [
      'allow bundle',
      (g) => g.setBundleAllowed('b', true),
      'PUT',
      '/bundles/b/allowed',
      { allowed: true },
    ],
    ['task run', (g) => g.taskRun('T'), 'GET', '/tasks/T/run', undefined],
    ['grants', (g) => g.grantRun('T', ['h']), 'POST', '/run-grants', { taskId: 'T', hosts: ['h'] }],
  ] as [string, (g: ReturnType<typeof gateApi>) => Promise<unknown>, string, string, unknown][])(
    '%s',
    async (_name, call, method, path, body) => {
      const { gate, last } = client();
      await call(gate);
      expect(last()).toEqual({ url: `${API}/v1/gate${path}`, method, body });
    },
  );

  it('passes the step-up code of a refused agent skip-all through', async () => {
    const gate = answering(403, { code: 'step_up_required' });
    await expect(gate.setAgentSkipAll('A', true)).rejects.toBeInstanceOf(ApiError);
    await expect(gate.setAgentSkipAll('A', true)).rejects.toMatchObject({
      code: 'step_up_required',
    });
  });

  it('carries the agents whose skip-all is on in the status', async () => {
    const body = { mode: 'enforce', skipAll: false, overrideAgentIds: [], skipAllAgentIds: ['A'] };
    expect(await answering(200, body).status()).toEqual(body);
  });
});
