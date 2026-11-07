import { ApiError } from '../api';
import { sendTaskFeedback } from './taskFeedbackApi';

const HTTP_CONFLICT = 409;
const TOKEN = 'tok';
const TASK_ID = '01J00000000000000000000001';

const fetchMock = jest.fn();
const config = { apiUrl: 'http://api', ingestionUrl: 'http://i', getToken: () => TOKEN };

function reply(status: number, body?: unknown): void {
  fetchMock.mockResolvedValueOnce({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  global.fetch = fetchMock as unknown as typeof fetch;
});

describe('sendTaskFeedback', () => {
  it('posts the verdict with the bearer token and returns the stored response', async () => {
    reply(200, { taskId: TASK_ID, verdict: 'down' });
    const result = await sendTaskFeedback(config, TASK_ID, 'up');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`http://api/v1/tasks/${TASK_ID}/feedback`);
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(init.body)).toEqual({ verdict: 'up' });
    expect(result).toEqual({ taskId: TASK_ID, verdict: 'down' });
  });

  it('encodes the task id in the path', async () => {
    reply(200, { taskId: 'a/b', verdict: 'up' });
    await sendTaskFeedback(config, 'a/b', 'up');
    expect(fetchMock.mock.calls[0][0]).toBe('http://api/v1/tasks/a%2Fb/feedback');
  });

  it('rejects a response that is not a stored verdict', async () => {
    reply(200, { taskId: TASK_ID, verdict: 'sideways' });
    await expect(sendTaskFeedback(config, TASK_ID, 'up')).rejects.toThrow();
  });

  it('rejects with an ApiError when the task is not finished', async () => {
    reply(HTTP_CONFLICT, { code: 'task_not_finished' });
    await expect(sendTaskFeedback(config, TASK_ID, 'up')).rejects.toMatchObject({
      constructor: ApiError,
      code: 'conflict',
      reason: 'task_not_finished',
    });
  });
});
