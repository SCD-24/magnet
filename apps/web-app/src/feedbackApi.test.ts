import { ApiError } from './api';
import { feedbackApi } from './feedbackApi';

const config = { apiUrl: 'http://api', ingestionUrl: 'http://i', getToken: () => 'tok' };
const api = feedbackApi(config);
const fetchMock = jest.fn();
const realFetch = globalThis.fetch;

const REPORT = {
  id: '01J0000000000000000000000R',
  user_id: '01J0000000000000000000000U',
  kind: 'bug',
  text: 'The send button stays disabled.',
  thread_id: null,
  agent_id: null,
  client: { userAgent: 'test', path: '/chat', appVersion: '1.2.0' },
  created_at: '2026-11-01T10:00:00Z',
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

describe('feedbackApi', () => {
  it('posts a report and resolves its id', async () => {
    reply(201, { id: REPORT.id });
    const input = { kind: 'bug' as const, text: 'Stuck.', client: { path: '/chat' } };
    await expect(api.createFeedback(input)).resolves.toEqual({ id: REPORT.id });
    const [url, init] = fetchMock.mock.calls[0];
    expect([url, init.method, JSON.parse(init.body)]).toEqual([
      'http://api/v1/feedback',
      'POST',
      { kind: 'bug', text: 'Stuck.', client: { path: '/chat' } },
    ]);
  });

  it('rejects a rate-limited report with its reason', async () => {
    reply(429, { code: 'rate_limited', message: 'too many feedback reports; try again later' });
    const error = await api
      .createFeedback({ kind: 'idea', text: 'More.' })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 429, reason: 'rate_limited' });
  });

  it('lists one admin page with limit and before, and reads nextBefore', async () => {
    reply(200, { reports: [REPORT], nextBefore: REPORT.id });
    await expect(
      api.listAdminFeedback({ limit: 20, before: '01J0000000000000000000000Z' }),
    ).resolves.toEqual({ reports: [REPORT], nextBefore: REPORT.id });
    expect(fetchMock.mock.calls[0][0]).toBe(
      'http://api/v1/admin/feedback?limit=20&before=01J0000000000000000000000Z',
    );
  });

  it('lists the first admin page without a query', async () => {
    reply(200, { reports: [], nextBefore: null });
    await expect(api.listAdminFeedback()).resolves.toEqual({ reports: [], nextBefore: null });
    expect(fetchMock.mock.calls[0][0]).toBe('http://api/v1/admin/feedback');
  });
});
