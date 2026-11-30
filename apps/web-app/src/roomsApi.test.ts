import { ApiError } from './api';
import { conflictRoom, roomsApi } from './roomsApi';

const ROOM = {
  id: 'r1',
  title: 'Launch',
  lead_agent_id: 'a1',
  archived_at: null,
  version: 2,
  created_at: '2025-01-02T03:04:05.000Z',
};
const MEMBER = { room_id: 'r1', agent_id: 'a1', wake: 'mention', joined_at: ROOM.created_at };
const PAUSE_ID = '01JZ0000000000000000000001';
const PAUSE = { id: PAUSE_ID, correlationId: PAUSE_ID };

const fetchMock = jest.fn();
const api = roomsApi({ apiUrl: 'http://api', ingestionUrl: 'http://i', getToken: () => 'tok' });

function reply(status: number, body: unknown): void {
  fetchMock.mockResolvedValueOnce({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });
}

function lastCall(): { url: string; init: RequestInit } {
  const [url, init] = fetchMock.mock.calls[fetchMock.mock.calls.length - 1] as [
    string,
    RequestInit,
  ];
  return { url, init };
}

beforeEach(() => {
  fetchMock.mockReset();
  global.fetch = fetchMock as unknown as typeof fetch;
});

describe('roomsApi', () => {
  it('lists rooms, asking for archived ones when told to', async () => {
    reply(200, { rooms: [ROOM], nextPageToken: '' });
    const page = await api.listRooms({ includeArchived: true, limit: 5 });
    expect(page.rooms).toEqual([ROOM]);
    expect(lastCall().url).toBe('http://api/v1/rooms?include_archived=true&limit=5');
    expect(lastCall().init.headers).toMatchObject({ Authorization: 'Bearer tok' });
  });

  it('lists without a query string by default', async () => {
    reply(200, { rooms: [], nextPageToken: '' });
    await api.listRooms();
    expect(lastCall().url).toBe('http://api/v1/rooms');
  });

  it('rejects a list response that breaks the contract', async () => {
    reply(200, { rooms: [{ id: 'r1' }], nextPageToken: '' });
    await expect(api.listRooms()).rejects.toThrow();
  });

  it('gets a room with its members and the pause in force', async () => {
    reply(200, { ...ROOM, members: [MEMBER], active_pause: PAUSE });
    const room = await api.getRoom('r/1');
    expect(room.members).toEqual([MEMBER]);
    expect(room.active_pause).toEqual(PAUSE);
    expect(lastCall().url).toBe('http://api/v1/rooms/r%2F1');
  });

  it('pauses a room with a body-less POST', async () => {
    reply(200, { pause: PAUSE, alreadyPaused: true });
    expect(await api.pauseRoom('r1')).toEqual({ pause: PAUSE, alreadyPaused: true });
    expect(lastCall().url).toBe('http://api/v1/rooms/r1/pauses');
    expect(lastCall().init.method).toBe('POST');
    expect(lastCall().init.body).toBeUndefined();
  });

  it('creates a room with a JSON body', async () => {
    reply(201, { ...ROOM, members: [MEMBER] });
    await api.createRoom({ title: 'Launch', agent_ids: ['a1'], wake: 'mention' });
    expect(lastCall().init.method).toBe('POST');
    expect(JSON.parse(lastCall().init.body as string)).toEqual({
      title: 'Launch',
      agent_ids: ['a1'],
      wake: 'mention',
    });
  });

  it('patches a room with the expected version', async () => {
    reply(200, { ...ROOM, archived_at: '2025-01-03T00:00:00.000Z', version: 3 });
    const room = await api.updateRoom('r1', 2, { archived: true });
    expect(room.version).toBe(3);
    expect(lastCall().init.method).toBe('PATCH');
    expect(JSON.parse(lastCall().init.body as string)).toEqual({
      archived: true,
      expected_version: 2,
    });
  });

  it('surfaces a version conflict with its reason', async () => {
    reply(409, { code: 'version_conflict', room: ROOM });
    const error = await api.updateRoom('r1', 1, { title: 'x' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).reason).toBe('version_conflict');
  });

  it('extracts the fresh room of a version conflict and nothing else', async () => {
    reply(409, { code: 'version_conflict', room: ROOM });
    const error = await api.updateRoom('r1', 1, { title: 'x' }).catch((e: unknown) => e);
    expect(conflictRoom(error)).toEqual(ROOM);
    expect(
      conflictRoom(new ApiError(409, 'conflict', 'not_archived', { room: ROOM })),
    ).toBeUndefined();
    expect(conflictRoom(new ApiError(409, 'conflict', 'version_conflict', {}))).toBeUndefined();
    expect(conflictRoom(new Error('x'))).toBeUndefined();
  });

  it('puts and removes a member', async () => {
    reply(200, MEMBER);
    expect(await api.putRoomMember('r1', 'a1', 'all')).toEqual(MEMBER);
    expect(lastCall().url).toBe('http://api/v1/rooms/r1/members/a1');
    expect(lastCall().init.method).toBe('PUT');
    expect(JSON.parse(lastCall().init.body as string)).toEqual({ wake: 'all' });
    reply(204, undefined);
    await api.removeRoomMember('r1', 'a1');
    expect(lastCall().init.method).toBe('DELETE');
  });

  it('deletes a room', async () => {
    reply(204, undefined);
    await api.deleteRoom('r1');
    expect(lastCall().url).toBe('http://api/v1/rooms/r1');
    expect(lastCall().init.method).toBe('DELETE');
  });
});
