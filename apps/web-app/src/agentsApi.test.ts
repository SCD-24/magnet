import { agentsApi, ProfileConflictError } from './agentsApi';

const fetchMock = jest.fn();
const api = agentsApi({ apiUrl: 'http://api', ingestionUrl: 'http://i', getToken: () => 'tok' });

function reply(status: number, body: unknown): void {
  fetchMock.mockResolvedValueOnce({ ok: status < 300, status, json: async () => body });
}

beforeEach(() => {
  fetchMock.mockReset();
  (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;
});

const DETAIL = {
  id: 'A1',
  handle: 'atlas',
  status: 'active',
  title: 'atlas',
  description: '',
  instructions: '',
  modelClass: 'coordinator',
  version: 2,
  model_provider: null,
  model_id: null,
  effective_model: {
    provider: 'anthropic',
    model: 'claude-sonnet-4',
    source: 'default',
    status: 'provider_needs_reauth',
  },
};

const TOTALS = {
  calls: 1,
  input_tokens: 10,
  output_tokens: 5,
  cache_read_tokens: 0,
  cache_write_tokens: 0,
  cost_usd_micros: 42,
  cost_complete: false,
};

describe('getAgentDetail', () => {
  it('GETs the agent with the bearer token and parses effective_model', async () => {
    reply(200, DETAIL);
    await expect(api.getAgentDetail('a/1')).resolves.toEqual(DETAIL);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://api/v1/agents/a%2F1');
    expect(init.method).toBe('GET');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok');
  });

  it('accepts a null effective_model', async () => {
    reply(200, { ...DETAIL, effective_model: null });
    await expect(api.getAgentDetail('A1')).resolves.toMatchObject({ effective_model: null });
  });

  it('rejects a body that does not match the contract', async () => {
    reply(200, { ...DETAIL, effective_model: { ...DETAIL.effective_model, status: 'weird' } });
    await expect(api.getAgentDetail('A1')).rejects.toThrow();
  });

  it('rejects with an ApiError on a failure status', async () => {
    reply(404, { code: 'not_found' });
    await expect(api.getAgentDetail('A1')).rejects.toMatchObject({ status: 404 });
  });
});

describe('getAgentUsage', () => {
  it('GETs the usage with the default window and parses it', async () => {
    const usage = {
      agent_id: 'A1',
      from: '2025-01-01T00:00:00.000Z',
      to: '2025-01-31T00:00:00.000Z',
      totals: TOTALS,
      by_model: [{ provider: 'openai', model: 'gpt-5', ...TOTALS }],
    };
    reply(200, usage);
    await expect(api.getAgentUsage('A1')).resolves.toEqual(usage);
    expect((fetchMock.mock.calls[0] as [string])[0]).toBe('http://api/v1/agents/A1/usage');
  });

  it('rejects a body that does not match the contract', async () => {
    reply(200, { agent_id: 'A1' });
    await expect(api.getAgentUsage('A1')).rejects.toThrow();
  });

  it('rejects with an ApiError on a failure status', async () => {
    reply(500, { code: 'boom' });
    await expect(api.getAgentUsage('A1')).rejects.toMatchObject({ status: 500 });
  });
});

describe('deleteAgentPermanently', () => {
  it('DELETEs /permanent', async () => {
    reply(204, undefined);
    await api.deleteAgentPermanently('A1');
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://api/v1/agents/A1/permanent');
    expect(init.method).toBe('DELETE');
  });

  it('rejects with an ApiError when the agent is not archived', async () => {
    reply(409, { code: 'not_archived' });
    await expect(api.deleteAgentPermanently('A1')).rejects.toMatchObject({ status: 409 });
  });
});

const ARCHIVED = {
  id: 'A1',
  handle: 'atlas',
  status: 'archived',
  title: 'atlas',
  description: '',
  instructions: 'Ship it.',
  modelClass: 'coordinator',
  version: 4,
  model_provider: null,
  model_id: null,
};

describe('archiveAgent', () => {
  it('DELETEs with expected_version, then reads the archived agent', async () => {
    reply(204, undefined);
    reply(200, ARCHIVED);
    await expect(api.archiveAgent('a/1', 3)).resolves.toEqual(ARCHIVED);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://api/v1/agents/a%2F1?expected_version=3');
    expect(init.method).toBe('DELETE');
    const [read, readInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(read).toBe('http://api/v1/agents/a%2F1');
    expect(readInit.method).toBe('GET');
  });

  it('maps 409 version_conflict to a ProfileConflictError with the current agent', async () => {
    reply(409, { code: 'version_conflict', message: 'stale', agent: ARCHIVED });
    const err: unknown = await api.archiveAgent('A1', 2).catch((e) => e);
    expect(err).toBeInstanceOf(ProfileConflictError);
    expect((err as ProfileConflictError).agent).toMatchObject({ id: 'A1', version: 4 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps default_agent as an ApiError reason', async () => {
    reply(409, { code: 'default_agent' });
    await expect(api.archiveAgent('A1', 2)).rejects.toMatchObject({
      status: 409,
      reason: 'default_agent',
    });
  });
});

describe('unarchiveAgent', () => {
  it('POSTs :unarchive with expected_version and returns the restored agent', async () => {
    const restored = { ...ARCHIVED, status: 'active', version: 5 };
    reply(200, restored);
    await expect(api.unarchiveAgent('a/1', 4)).resolves.toEqual(restored);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://api/v1/agents/a%2F1:unarchive?expected_version=4');
    expect(init.method).toBe('POST');
  });

  it('maps 409 version_conflict to a ProfileConflictError', async () => {
    reply(409, { code: 'version_conflict', message: 'stale', agent: ARCHIVED });
    await expect(api.unarchiveAgent('A1', 1)).rejects.toBeInstanceOf(ProfileConflictError);
  });

  it('rejects with an ApiError on 404', async () => {
    reply(404, { code: 'not_found' });
    await expect(api.unarchiveAgent('A1', 1)).rejects.toMatchObject({ status: 404 });
  });
});

describe('updateAgentProfile', () => {
  const SAVED = {
    id: 'A1',
    handle: 'atlas',
    status: 'active',
    title: 'Release captain',
    description: '',
    instructions: 'Ship it.',
    modelClass: 'coordinator',
    version: 3,
    model_provider: null,
    model_id: null,
  };

  it('updateAgentProfile sends only changed fields with expected_version', async () => {
    reply(200, SAVED);
    const saved = await api.updateAgentProfile('a/1', 2, { title: 'Release captain' });
    expect(saved).toEqual(SAVED);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://api/v1/agents/a%2F1');
    expect(init.method).toBe('PATCH');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok');
    expect(JSON.parse(init.body as string)).toEqual({
      expected_version: 2,
      title: 'Release captain',
    });
  });

  it('sends an empty description to clear it', async () => {
    reply(200, SAVED);
    await api.updateAgentProfile('A1', 2, { description: '' });
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(JSON.parse(init.body as string)).toEqual({ expected_version: 2, description: '' });
  });

  it('maps 409 version_conflict with the current agent', async () => {
    reply(409, { code: 'version_conflict', message: 'stale', agent: { ...SAVED, version: 5 } });
    const err: unknown = await api.updateAgentProfile('A1', 2, { title: 'X' }).catch((e) => e);
    expect(err).toBeInstanceOf(ProfileConflictError);
    expect((err as ProfileConflictError).agent).toMatchObject({ id: 'A1', version: 5 });
  });

  it('rethrows other failures as ApiError', async () => {
    reply(503, { code: 'agent_admin_unavailable' });
    await expect(api.updateAgentProfile('A1', 2, { title: 'X' })).rejects.toMatchObject({
      status: 503,
    });
  });

  it('rejects an empty title client-side', async () => {
    await expect(api.updateAgentProfile('A1', 2, { title: '' })).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects an empty patch client-side', async () => {
    await expect(api.updateAgentProfile('A1', 2, {})).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('getAgentTools', () => {
  it('GETs the tool allowlist and parses it', async () => {
    const body = {
      version: 3,
      tools: [
        {
          tool_id: 'web_search',
          version: 1,
          actions: ['search'],
          name: 'Web search',
          description: '',
        },
      ],
    };
    reply(200, body);
    await expect(api.getAgentTools('A1')).resolves.toEqual(body);
    expect((fetchMock.mock.calls[0] as [string])[0]).toBe('http://api/v1/agents/A1/tools');
  });

  it('rejects a body that does not match the contract', async () => {
    reply(200, { tools: 'x' });
    await expect(api.getAgentTools('A1')).rejects.toThrow();
  });
});

describe('putAgentTools', () => {
  const grants = [{ tool_id: 'computer', version: 1, actions: ['click'] }];

  it('PUTs the full allowlist with the expected version and parses the reply', async () => {
    const body = {
      agent: { id: 'A1', handle: 'a', status: 'active', version: 4 },
      changed: true,
      version: 4,
    };
    reply(200, body);
    await expect(api.putAgentTools('A1', grants, 3)).resolves.toEqual(body);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://api/v1/agents/A1/tools');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body as string)).toEqual({ tools: grants, expected_version: 3 });
  });

  it('sends acknowledge only when asked', async () => {
    const body = {
      agent: { id: 'A1', handle: 'a', status: 'active', version: 4 },
      changed: true,
      version: 4,
    };
    reply(200, body);
    await api.putAgentTools('A1', grants, 3, true);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({
      tools: grants,
      expected_version: 3,
      acknowledge: true,
    });
  });

  it('rejects an invalid allowlist without calling the API', async () => {
    await expect(api.putAgentTools('A1', [grants[0]!, grants[0]!], 3)).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('surfaces a server refusal', async () => {
    reply(409, { code: 'version_conflict' });
    await expect(api.putAgentTools('A1', grants, 3)).rejects.toMatchObject({ status: 409 });
  });
});

describe('agent delegates', () => {
  const T1 = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
  const T2 = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
  const body = {
    agent_id: T1,
    version: 4,
    can_delegate_to: [{ agent_id: T2, handle: 'dev-agent' }],
  };

  it('GETs the targets with their handles', async () => {
    reply(200, body);
    await expect(api.getAgentDelegates(T1)).resolves.toEqual(body);
    expect(fetchMock.mock.calls[0]![0]).toBe(`http://api/v1/agents/${T1}/delegates`);
  });

  it('PUTs the complete list with the expected version', async () => {
    reply(200, body);
    await expect(api.putAgentDelegates(T1, [T2], 3)).resolves.toEqual(body);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`http://api/v1/agents/${T1}/delegates`);
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body as string)).toEqual({ expected_version: 3, can_delegate_to: [T2] });
  });

  it('rejects duplicate ids and more than 8 targets without calling the API', async () => {
    await expect(api.putAgentDelegates(T1, [T2, T2], 3)).rejects.toThrow();
    const nine = Array.from({ length: 9 }, (_, i) => `01ARZ3NDEKTSV4RRFFQ69G5FA${String(i)}`);
    await expect(api.putAgentDelegates(T1, nine, 3)).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('maps a 409 version_conflict to a ProfileConflictError carrying the current agent', async () => {
    reply(409, { code: 'version_conflict', message: 'stale', agent: ARCHIVED });
    await expect(api.putAgentDelegates(T1, [T2], 3)).rejects.toBeInstanceOf(ProfileConflictError);
  });

  it('surfaces a 400 refusal as an ApiError', async () => {
    reply(400, { code: 'invalid_delegate' });
    await expect(api.putAgentDelegates(T1, [T2], 3)).rejects.toMatchObject({ status: 400 });
  });
});

describe('setDefaultAgent', () => {
  const NEW_DEFAULT = '01ARZ3NDEKTSV4RRFFQ69G5FAV';

  it('PUTs the agent id to /v1/me/default-agent and returns the parsed response', async () => {
    reply(200, { defaultAgentId: NEW_DEFAULT });
    await expect(api.setDefaultAgent(NEW_DEFAULT)).resolves.toEqual({
      defaultAgentId: NEW_DEFAULT,
    });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://api/v1/me/default-agent');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body as string)).toEqual({ agentId: NEW_DEFAULT });
  });

  it('keeps agent_archived as an ApiError reason', async () => {
    reply(409, { code: 'agent_archived' });
    await expect(api.setDefaultAgent(NEW_DEFAULT)).rejects.toMatchObject({
      status: 409,
      reason: 'agent_archived',
    });
  });

  it('rejects a response that breaks the contract', async () => {
    reply(200, { defaultAgentId: 'nope' });
    await expect(api.setDefaultAgent(NEW_DEFAULT)).rejects.toThrow();
  });
});
