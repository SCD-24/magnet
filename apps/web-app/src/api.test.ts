import { ApiError, createApi, describeApiError, isUnauthorized, tooManyActionsCopy } from './api';
import { resetSkewState, setSkew } from './version/skewState';

const fetchMock = jest.fn();

function reply(status: number, body: unknown): void {
  fetchMock.mockResolvedValueOnce({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });
}

const api = createApi({
  apiUrl: 'http://api',
  ingestionUrl: 'http://ingest',
  getToken: () => 'tok',
});

beforeEach(() => {
  fetchMock.mockReset();
  (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;
});

describe('api', () => {
  it('sends the bearer token on getMe', async () => {
    const me = { userId: 'u', username: 'n', defaultAgentId: null, modelProvidersReady: null };
    reply(200, me);
    await expect(api.getMe()).resolves.toEqual(me);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://api/v1/me');
    expect(init.headers.Authorization).toBe('Bearer tok');
  });

  it('builds query strings for agents and thread events', async () => {
    reply(200, { agents: [], nextPageToken: null });
    reply(200, { events: [], nextAfter: null });
    await api.listAgents({ pageToken: 'p', limit: 10 });
    await api.getThreadEvents('T1', { after: 'E1' });
    expect(fetchMock.mock.calls[0][0]).toBe('http://api/v1/agents?pageToken=p&limit=10');
    expect(fetchMock.mock.calls[1][0]).toBe('http://api/v1/threads/T1/events?after=E1');
  });

  it('reads the latest history page and older pages by message count', async () => {
    const created = { id: '01JDQ6Z0000000000000000001', type: 'task.created', payload: {} };
    const latest = { events: [], prevBefore: '01JDQ6Z0000000000000000009', openTasks: [created] };
    const older = { events: [created], prevBefore: null };
    reply(200, latest);
    reply(200, older);
    reply(200, older);
    await expect(api.getLatestThreadEvents('T1')).resolves.toEqual(latest);
    await expect(api.getThreadEventsBefore('T1', 'E9', { messages: 30 })).resolves.toEqual(older);
    await api.getLatestThreadEvents('T1', { messages: 5 });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'http://api/v1/threads/T1/events?latest=true',
      'http://api/v1/threads/T1/events?before=E9&messages=30',
      'http://api/v1/threads/T1/events?latest=true&messages=5',
    ]);
  });

  it('lists archived agents with include_archived', async () => {
    reply(200, { agents: [], nextPageToken: null });
    await api.listAgents({ includeArchived: true, pageToken: 'p' });
    expect(fetchMock.mock.calls[0][0]).toBe(
      'http://api/v1/agents?pageToken=p&include_archived=true',
    );
  });

  it('posts messages to event-ingestion as JSON', async () => {
    reply(202, { eventId: 'E' });
    await api.postMessage({ threadId: 'T', text: 'hi', targetAgentId: 'A' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://ingest/v1/messages');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer tok');
    expect(JSON.parse(init.body)).toEqual({ threadId: 'T', text: 'hi', targetAgentId: 'A' });
  });

  it('asks platform-api to cancel tasks', async () => {
    const taskIds = ['01JAAAAAAAAAAAAAAAAAAAAAAA'];
    reply(202, { task_ids: taskIds });
    await expect(api.cancelTasks?.(taskIds)).resolves.toEqual({ task_ids: taskIds });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://api/v1/tasks:cancel');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ task_ids: taskIds });
  });

  it('posts attachment references with empty text', async () => {
    reply(202, { eventId: 'E' });
    const attachments = [
      {
        path: 'uploads/T/01JAAAAAAAAAAAAAAAAAAAAAAA-a.png',
        version: 1,
        sha256: 'a'.repeat(64),
        name: 'a.png',
        mediaType: 'image/png',
        size: 5,
      },
    ];
    await api.postMessage({ threadId: 'T', text: '', attachments });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      threadId: 'T',
      text: '',
      attachments,
    });
  });

  it('creates an agent with a POST to /v1/agents and resolves the agent', async () => {
    const agent = { id: 'A9', handle: '@dev-1', status: 'active' };
    reply(201, agent);
    const input = {
      handle: 'dev-1',
      title: 'Dev',
      role: 'dev' as const,
      provider: 'p',
      model: 'm',
    };
    await expect(api.createAgent(input)).resolves.toEqual(agent);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://api/v1/agents');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer tok');
    expect(JSON.parse(init.body)).toEqual(input);
  });

  it('rejects a taken handle with a conflict error', async () => {
    reply(409, { code: 'handle_taken', message: 'handle is already taken' });
    const error = await api.createAgent({ handle: 'dev-1', role: 'dev' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 409, code: 'conflict', reason: 'handle_taken' });
  });

  it('lists approvals with filters and posts decisions', async () => {
    reply(200, { approvals: [], nextAfter: null });
    reply(200, { approved: true, ruleId: null });
    await api.listApprovals({ threadId: 'T', status: 'pending', after: 'A1', limit: 5 });
    await api.decideApproval('AP1', { approve: true, actionHash: 'h', alwaysAllow: true });
    expect(fetchMock.mock.calls[0][0]).toBe(
      'http://api/v1/approvals?threadId=T&status=pending&after=A1&limit=5',
    );
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe('http://api/v1/approvals/AP1/decision');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ approve: true, actionHash: 'h', alwaysAllow: true });
  });

  it('posts side questions with side:true and keeps the thread_archived reason', async () => {
    reply(409, { code: 'thread_archived', message: 'thread is archived' });
    const error = await api
      .postMessage({ threadId: 'T', text: 'why?', side: true })
      .catch((e: unknown) => e);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      threadId: 'T',
      text: 'why?',
      side: true,
    });
    expect(error).toMatchObject({ status: 409, code: 'conflict', reason: 'thread_archived' });
  });

  it('lists agent threads with include_archived', async () => {
    reply(200, { threads: [] });
    await api.listAgentThreads('A', { include_archived: true });
    expect(fetchMock.mock.calls[0][0]).toBe('http://api/v1/agents/A/threads?include_archived=true');
  });

  it('keeps the reason of a conflict', async () => {
    reply(409, { code: 'already_decided', message: 'm' });
    const input = { approve: false, actionHash: 'h' };
    const error = await api.decideApproval('X', input).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'conflict', reason: 'already_decided' });
  });

  it.each([
    [403, { code: 'step_up_required', message: 'm' }, 'step_up_required'],
    [409, { code: 'approval_expired', message: 'm' }, 'conflict'],
    [404, { code: 'not_found', message: 'm' }, 'not_found'],
    [401, {}, 'unauthorized'],
    [403, { code: 'user_not_provisioned', message: 'm' }, 'not_provisioned'],
    [403, { code: 'other', message: 'm' }, 'unknown'],
    [400, { code: 'invalid_body', message: 'm' }, 'validation'],
    [413, { code: 'payload_too_large', message: 'm' }, 'too_large'],
    [500, {}, 'unknown'],
  ])('maps status %i %j to %s', async (status, body, code) => {
    reply(status, body);
    const error = await api.postMessage({ threadId: 'T', text: 'x' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status, code });
    expect(describeApiError(error)).not.toBe('');
  });

  it('names the length limit for a 400 invalid_body on the message text', async () => {
    reply(400, {
      code: 'invalid_body',
      message: 'invalid request body',
      fields: { text: ['Too big: expected string to have <=8000 characters'] },
    });
    const error = await api.postMessage({ threadId: 'T', text: 'x' }).catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 400, code: 'validation', reason: 'invalid_body' });
    expect(describeApiError(error)).toBe(
      'That message is over 8,000 characters. Shorten it or split it into two messages.',
    );
  });

  it('uses the same sentence for a 413 on a message', async () => {
    reply(413, { code: 'payload_too_large', message: 'm' });
    const error = await api.postMessage({ threadId: 'T', text: 'x' }).catch((e: unknown) => e);
    expect(describeApiError(error)).toBe(
      'That message is over 8,000 characters. Shorten it or split it into two messages.',
    );
  });

  it.each([
    [{ code: 'invalid_body', message: 'm', fields: { threadId: ['Invalid'] } }],
    [{ code: 'invalid_body', message: 'm', fields: {} }],
    [{ code: 'invalid_body', message: 'm' }],
    [{ code: 'other', message: 'm', fields: { text: ['x'] } }],
  ])('keeps the generic rejection for a 400 without a text field error %j', async (body) => {
    reply(400, body);
    const error = await api.postMessage({ threadId: 'T', text: 'x' }).catch((e: unknown) => e);
    expect(describeApiError(error)).toBe('That message was rejected. Check it and try again.');
  });

  it('reports a 503 auth_unavailable as temporary, not as a sign-out', async () => {
    reply(503, { code: 'auth_unavailable', message: 'm' });
    const error = await api.postMessage({ threadId: 'T', text: 'x' }).catch((e: unknown) => e);
    expect(error).toMatchObject({
      status: 503,
      code: 'auth_unavailable',
      reason: 'auth_unavailable',
    });
    expect(describeApiError(error)).toBe(
      'Sign-in service is temporarily unavailable. Try again in a moment.',
    );
  });

  it('ignores a legacy error body and maps by status', async () => {
    reply(401, { error: 'step_up_required' });
    const error = await api.postMessage({ threadId: 'T', text: 'x' }).catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 401, code: 'unauthorized', reason: '' });
  });

  it('rejects without a token and does not call fetch', async () => {
    const anon = createApi({ apiUrl: 'a', ingestionUrl: 'b', getToken: () => null });
    await expect(anon.getMe()).rejects.toMatchObject({ code: 'unauthorized' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe('while the server is the older side', () => {
    const UNSUPPORTED = "Your server doesn't support this yet.";

    afterEach(() => {
      resetSkewState();
    });

    async function failWith(status: number, body: unknown): Promise<unknown> {
      reply(status, body);
      return api.postMessage({ threadId: 'T', text: 'x' }).catch((e: unknown) => e);
    }

    it.each([
      [501, {}, 'unknown'],
      [404, { code: 'not_found', message: 'not found' }, 'not_found'],
      [404, { code: 'not_found' }, 'not_found'],
    ])('describes %i %j as unsupported and keeps code %s', async (status, body, code) => {
      setSkew('server_older');
      const error = await failWith(status, body);
      expect(error).toMatchObject({ status, code });
      expect(describeApiError(error)).toBe(UNSUPPORTED);
    });

    it.each([
      [404, { code: 'not_found', message: 'agent not found' }, 'That request no longer exists.'],
      [404, { code: 'unknown_skill', message: 'm' }, 'That request no longer exists.'],
      [404, { code: 'vm_not_found', message: 'm' }, 'That request no longer exists.'],
      [500, {}, 'Could not send your message.'],
    ])('describes %i %j as today', async (status, body, text) => {
      setSkew('server_older');
      const error = await failWith(status, body);
      expect(describeApiError(error)).toBe(text);
    });

    it.each(['none', 'web_older'] as const)('changes nothing with skew %s', async (skew) => {
      setSkew(skew);
      const generic = await failWith(404, { code: 'not_found', message: 'not found' });
      const notImplemented = await failWith(501, {});
      expect(generic).toMatchObject({ status: 404, code: 'not_found' });
      expect(notImplemented).toMatchObject({ status: 501, code: 'unknown' });
      expect(describeApiError(generic)).toBe('That request no longer exists.');
      expect(describeApiError(notImplemented)).toBe('Could not send your message.');
    });
  });

  it('isUnauthorized is true only for an ApiError with code unauthorized', () => {
    expect(isUnauthorized(new ApiError(401, 'unauthorized'))).toBe(true);
    expect(isUnauthorized(new ApiError(409, 'conflict', 'already_decided'))).toBe(false);
    expect(isUnauthorized(new Error('unauthorized'))).toBe(false);
    expect(isUnauthorized({ code: 'unauthorized' })).toBe(false);
    expect(isUnauthorized(undefined)).toBe(false);
  });
});

describe('tooManyActionsCopy', () => {
  const refused = new ApiError(400, 'validation', 'too_many_actions');

  it('words the refusal for an agent or for the new-agent defaults', () => {
    expect(tooManyActionsCopy(refused)).toMatch(/^This would give the agent more than 120 /);
    expect(tooManyActionsCopy(refused, 'defaults')).toBe(
      'New agents can start with at most 120 tool actions. Turn another tool off first.',
    );
  });

  it('is undefined for every other error', () => {
    expect(tooManyActionsCopy(new ApiError(400, 'validation', 'other'))).toBeUndefined();
    expect(tooManyActionsCopy(new Error('too_many_actions'))).toBeUndefined();
  });
});
