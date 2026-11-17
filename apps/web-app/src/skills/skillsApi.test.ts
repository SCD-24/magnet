import { ApiError } from '../api';
import { agentSkillsApi, skillsApi } from './skillsApi';

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_NO_CONTENT = 204;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const TOKEN = 'tok';
const BASE = 'http://api/v1/me/skills';
const AGENT_ID = '01J00000000000000000000001';

const fetchMock = jest.fn();

function reply(status: number, body?: unknown): void {
  fetchMock.mockResolvedValueOnce({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });
}

function call(index = 0): { url: string; method: string; body: unknown } {
  const [url, init] = fetchMock.mock.calls[index];
  expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  return { url, method: init.method, body: init.body && JSON.parse(init.body) };
}

const config = { apiUrl: 'http://api', ingestionUrl: 'http://i', getToken: () => TOKEN };
const api = skillsApi(config);
const agents = agentSkillsApi(config);

const texts = { name: 'Release notes', description: 'Write them.', instructions: 'Be brief.' };
const custom = { key: 'release-notes', builtin: false, customized: false, ...texts };
const agentSkill = { key: 'web-research', name: 'web-research', description: 'd', enabled: false };

beforeEach(() => {
  fetchMock.mockReset();
  (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;
});

describe('skillsApi', () => {
  it('lists, creates, updates, deletes and resets through /v1/me/skills', async () => {
    reply(HTTP_OK, { skills: [custom] });
    reply(HTTP_CREATED, custom);
    reply(HTTP_OK, custom);
    reply(HTTP_NO_CONTENT);
    reply(HTTP_NO_CONTENT);
    await expect(api.listSkills()).resolves.toEqual([custom]);
    await expect(api.createSkill(texts)).resolves.toEqual(custom);
    await expect(api.updateSkill('a b', texts)).resolves.toEqual(custom);
    await expect(api.deleteSkill('release-notes')).resolves.toBeUndefined();
    await expect(api.resetDefaults()).resolves.toBeUndefined();
    expect([0, 1, 2, 3, 4].map((i) => call(i))).toEqual([
      { url: BASE, method: 'GET', body: undefined },
      { url: BASE, method: 'POST', body: texts },
      { url: `${BASE}/a%20b`, method: 'PUT', body: texts },
      { url: `${BASE}/release-notes`, method: 'DELETE', body: undefined },
      { url: `${BASE}:reset`, method: 'POST', body: {} },
    ]);
  });

  it('reads the versions and rolls back through /versions and /rollback', async () => {
    const version = { ...texts, version: 2, origin: 'user', created_at: '2026-03-01T10:00:00Z' };
    reply(HTTP_OK, { versions: [version] });
    reply(HTTP_OK, custom);
    await expect(api.versions('a b')).resolves.toEqual([version]);
    await expect(api.rollback('a b', 1)).resolves.toBeUndefined();
    expect([call(0), call(1)]).toEqual([
      { url: `${BASE}/a%20b/versions`, method: 'GET', body: undefined },
      { url: `${BASE}/a%20b/rollback`, method: 'POST', body: { version: 1 } },
    ]);
  });

  it('rejects a version list that fails the contract and a refused rollback', async () => {
    reply(HTTP_OK, { versions: [{ version: 0 }] });
    reply(HTTP_CONFLICT, { code: 'skill_gone' });
    await expect(api.versions('x')).rejects.toThrow();
    await expect(api.rollback('x', 1)).rejects.toMatchObject({ reason: 'skill_gone' });
  });

  it('rejects with the server code as the reason on a conflict', async () => {
    reply(HTTP_CONFLICT, { code: 'skill_name_taken' });
    const error = await api.createSkill(texts).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: HTTP_CONFLICT, reason: 'skill_name_taken' });
  });

  it('rejects a body that fails the contract', async () => {
    reply(HTTP_OK, { skills: [{ key: 'x' }] });
    await expect(api.listSkills()).rejects.toThrow();
  });

  it('keeps the scope of a scoped skill and reads a missing scope as unscoped', async () => {
    const scoped = { ...custom, scope_agent_id: AGENT_ID, scope_agent_name: 'Atlas' };
    reply(HTTP_OK, { skills: [scoped, custom] });
    await expect(api.listSkills()).resolves.toEqual([scoped, custom]);
  });

  it('widens a skill through POST /widen and resolves with no body', async () => {
    reply(HTTP_NO_CONTENT);
    reply(HTTP_NOT_FOUND, { code: 'unknown_skill' });
    await expect(api.widen('a b')).resolves.toBeUndefined();
    await expect(api.widen('nope')).rejects.toMatchObject({ reason: 'unknown_skill' });
    expect([call(0), call(1)]).toEqual([
      { url: `${BASE}/a%20b/widen`, method: 'POST', body: {} },
      { url: `${BASE}/nope/widen`, method: 'POST', body: {} },
    ]);
  });

  it('sets a default through PUT /default and clears it through DELETE /default', async () => {
    const saved = { ...custom, defaultEnabled: false };
    reply(HTTP_OK, saved);
    reply(HTTP_NO_CONTENT);
    await expect(api.setDefault('a b', false)).resolves.toEqual(saved);
    await expect(api.clearDefault('a b')).resolves.toBeUndefined();
    expect([call(0), call(1)]).toEqual([
      { url: `${BASE}/a%20b/default`, method: 'PUT', body: { enabled: false } },
      { url: `${BASE}/a%20b/default`, method: 'DELETE', body: undefined },
    ]);
  });

  it('rejects a default answer that fails the contract and a refused clear', async () => {
    reply(HTTP_OK, { key: 'x' });
    reply(HTTP_NOT_FOUND, { code: 'unknown_skill' });
    await expect(api.setDefault('x', true)).rejects.toThrow();
    await expect(api.clearDefault('x')).rejects.toMatchObject({ reason: 'unknown_skill' });
  });
});

describe('agentSkillsApi', () => {
  it('lists an agent’s skills and switches one', async () => {
    reply(HTTP_OK, { skills: [agentSkill] });
    reply(HTTP_OK, { ...agentSkill, enabled: true });
    await expect(agents.listAgentSkills(AGENT_ID)).resolves.toEqual([agentSkill]);
    await expect(agents.setAgentSkill(AGENT_ID, 'web-research', true)).resolves.toEqual({
      ...agentSkill,
      enabled: true,
    });
    expect([call(0), call(1)]).toEqual([
      { url: `http://api/v1/agents/${AGENT_ID}/skills`, method: 'GET', body: undefined },
      {
        url: `http://api/v1/agents/${AGENT_ID}/skills/web-research`,
        method: 'PUT',
        body: { enabled: true },
      },
    ]);
  });
});
