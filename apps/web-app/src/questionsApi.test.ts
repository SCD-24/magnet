import { answerQuestion } from './questionsApi';

describe('answerQuestion', () => {
  const fetchMock = jest.fn();
  beforeEach(() => {
    fetchMock
      .mockReset()
      .mockResolvedValue({ ok: true, status: 204, json: () => Promise.resolve() });
    (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;
  });
  const config = { apiUrl: 'http://api', ingestionUrl: 'http://ing', getToken: () => 'tok' };

  it('posts the option ids to the question with the bearer token', async () => {
    await answerQuestion(config, 'q/1', ['a', 'b']);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://api/v1/questions/q%2F1/answer');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer tok');
    expect(JSON.parse(init.body)).toEqual({ optionIds: ['a', 'b'] });
  });

  it('rejects with an ApiError when the server refuses', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 404, json: () => Promise.resolve({}) });
    await expect(answerQuestion(config, 'q1', ['a'])).rejects.toMatchObject({ status: 404 });
  });
});
