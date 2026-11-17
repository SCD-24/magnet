import { BUILTIN_SETUPS } from '@magnet/api-contract/setups';
import { ApiError } from '../api';
import { setupsApi } from './setupsApi';

const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const KEY = 'custom-01arz3ndektsv4rrffq69g5fav';
const BASE = 'http://api/v1/me/setups';
const AGENT_URL = `http://api/v1/agents/${AGENT}/setup`;

const fetchMock = jest.fn();

function reply(status: number, body?: unknown): void {
  fetchMock.mockResolvedValueOnce({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });
}

function lastCall(): { url: string; method: string; body?: string } {
  const [url, init] = fetchMock.mock.calls.at(-1);
  return { url, method: init.method, body: init.body };
}

const api = setupsApi({ apiUrl: 'http://api', ingestionUrl: 'http://i', getToken: () => 't' });

const general = BUILTIN_SETUPS[0];
const GENERAL_ITEM = {
  key: general.key,
  builtin: true,
  title: general.title,
  description: general.description,
  tools: [],
  skills: [],
  subAgents: true,
  adds: [],
};
const SAVED_ITEM = {
  ...GENERAL_ITEM,
  key: KEY,
  builtin: false,
  title: 'Writer',
  adds: [{ tool_id: 'files', actions: ['write'] }],
};
const STATE = {
  key: KEY,
  title: 'Writer',
  subAgents: false,
  added: [{ tool_id: 'files', actions: ['write'] }],
  pendingSkills: [],
  definitionVersion: 4,
};
const PREVIEW = {
  key: KEY,
  adds: [{ tool_id: 'files', actions: ['write'] }],
  removes: [],
  skillsOn: ['release-notes'],
  skillsOff: [],
  subAgents: false,
  definitionVersion: 3,
};

beforeEach(() => {
  fetchMock.mockReset();
  (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;
});

describe('setupsApi', () => {
  it('lists, saves and deletes the user setups', async () => {
    reply(200, { setups: [GENERAL_ITEM, SAVED_ITEM] });
    await expect(api.listSetups()).resolves.toEqual([GENERAL_ITEM, SAVED_ITEM]);
    expect(lastCall()).toMatchObject({ url: BASE, method: 'GET' });

    const body = { title: 'Writer', description: '', fromAgent: AGENT };
    reply(201, SAVED_ITEM);
    await expect(api.saveSetup(body)).resolves.toEqual(SAVED_ITEM);
    expect(lastCall()).toEqual({ url: BASE, method: 'POST', body: JSON.stringify(body) });

    reply(204);
    await expect(api.deleteSetup(KEY)).resolves.toBeUndefined();
    expect(lastCall()).toMatchObject({ url: `${BASE}/${KEY}`, method: 'DELETE' });
  });

  it('reads, previews, applies and removes an agent setup', async () => {
    reply(200, STATE);
    await expect(api.getAgentSetup(AGENT)).resolves.toEqual(STATE);
    expect(lastCall()).toMatchObject({ url: AGENT_URL, method: 'GET' });

    reply(200, PREVIEW);
    await expect(api.previewSetup(AGENT, KEY)).resolves.toEqual(PREVIEW);
    expect(lastCall()).toMatchObject({ url: `${AGENT_URL}/preview?key=${KEY}`, method: 'GET' });

    reply(200, STATE);
    await expect(api.applySetup(AGENT, KEY, 3)).resolves.toEqual(STATE);
    expect(lastCall()).toEqual({
      url: AGENT_URL,
      method: 'PUT',
      body: JSON.stringify({ key: KEY, expected_version: 3 }),
    });

    const cleared = { ...STATE, key: null, title: 'General', added: [], definitionVersion: 5 };
    reply(200, cleared);
    await expect(api.removeSetup(AGENT, 4)).resolves.toEqual(cleared);
    expect(lastCall()).toMatchObject({ url: `${AGENT_URL}?expected_version=4`, method: 'DELETE' });
  });

  it('rejects a malformed reply and surfaces a conflict as an ApiError', async () => {
    reply(200, { setups: [{ key: 1 }] });
    await expect(api.listSetups()).rejects.toThrow();
    reply(409, { code: 'version_conflict', message: 'the agent changed' });
    await expect(api.applySetup(AGENT, KEY, 3)).rejects.toBeInstanceOf(ApiError);
  });
});
