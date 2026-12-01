import { act, renderHook, waitFor } from '@testing-library/react';
import type { Room, RoomMember } from '@magnet/api-contract';
import { ApiError, type Agent, type Api } from '../api';
import type { RoomDetail } from '../roomsApi';
import { mentionHandles } from './RoomPane';
import { MEMBER_LIMIT_NOTICE, useRoomMembership } from './useRoomMembership';
import { useRoomMembers } from './useRooms';

const JOINED = '2026-03-01T09:00:00.000Z';
const member = (agentId: string, wake: RoomMember['wake'] = 'mention'): RoomMember => ({
  room_id: 'r1',
  agent_id: agentId,
  wake,
  joined_at: JOINED,
});
const ROOM: RoomDetail = {
  id: 'r1',
  title: 'Launch plan',
  lead_agent_id: 'a',
  archived_at: null,
  version: 3,
  created_at: JOINED,
  members: [member('a'), member('b')],
};
const AGENTS = ['a', 'b', 'c'].map((id) => ({ id, handle: `${id}-bot` }) as Agent);

function conflict(code: string): ApiError {
  return new ApiError(409, 'conflict', code, { code });
}

function fakeApi() {
  return {
    getRoom: jest.fn().mockResolvedValue(ROOM),
    putRoomMember: jest.fn((_room: string, agentId: string, wake: RoomMember['wake']) =>
      Promise.resolve(member(agentId, wake)),
    ),
    removeRoomMember: jest.fn().mockResolvedValue(undefined),
    updateRoom: jest.fn(
      (_room: string, version: number, patch: { lead_agent_id?: string | null }) =>
        Promise.resolve({ ...ROOM, ...patch, version: version + 1 } as Room),
    ),
  };
}

async function setup(api = fakeApi()) {
  const onUnauthorized = jest.fn();
  const onRoomChange = jest.fn();
  const view = renderHook(() => {
    const loaded = useRoomMembers(api as unknown as Api, 'r1', onUnauthorized);
    const handleOf = (id: string): string => AGENTS.find((a) => a.id === id)?.handle ?? id;
    const membership = useRoomMembership({
      api,
      detail: loaded.detail ?? ROOM,
      setDetail: loaded.setDetail,
      refresh: loaded.refresh,
      onRoomChange,
      onUnauthorized,
      handleOf,
    });
    const members = (loaded.detail?.members ?? [])
      .map((m) => AGENTS.find((a) => a.id === m.agent_id))
      .filter((a): a is Agent => a !== undefined);
    return { loaded, membership, handles: mentionHandles(members) };
  });
  await waitFor(() => expect(view.result.current.loaded.status).toBe('ready'));
  api.getRoom.mockClear();
  return { api, onUnauthorized, onRoomChange, ...view };
}

const ids = (view: Awaited<ReturnType<typeof setup>>): string[] =>
  (view.result.current.loaded.detail?.members ?? []).map((m) => m.agent_id);

describe('useRoomMembership', () => {
  it('adds an agent optimistically with wake mention and updates the mention handles', async () => {
    const view = await setup();
    let pending: Promise<string[]> = Promise.resolve([]);
    let release = (): void => undefined;
    view.api.getRoom.mockResolvedValue({ ...ROOM, members: [...ROOM.members, member('c')] });
    view.api.putRoomMember.mockImplementationOnce(
      (_r: string, agentId: string) =>
        new Promise<RoomMember>((resolve) => {
          release = () => resolve(member(agentId));
        }),
    );
    act(() => {
      pending = view.result.current.membership.add(['c']);
    });
    expect(ids(view)).toEqual(['a', 'b', 'c']);
    expect(view.result.current.membership.saving.has('c')).toBe(true);
    expect(view.result.current.handles).toEqual(['a-bot', 'b-bot', 'c-bot', 'everyone']);
    await act(async () => {
      release();
      await pending;
    });
    expect(view.api.putRoomMember).toHaveBeenCalledWith('r1', 'c', 'mention');
    expect(view.result.current.membership.saving.size).toBe(0);
    expect(view.result.current.membership.announcement).toBe('@c-bot added');
  });

  it('adds an agent and refetches the room so the lead the Platform chose shows', async () => {
    const api = fakeApi();
    const solo: RoomDetail = { ...ROOM, lead_agent_id: null, members: [member('a')] };
    api.getRoom.mockResolvedValue(solo);
    const view = await setup(api);
    view.api.getRoom.mockResolvedValue({ ...ROOM, version: 4 });
    await act(() => view.result.current.membership.add(['b']));
    expect(view.api.getRoom).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(view.result.current.loaded.detail?.lead_agent_id).toBe('a'));
    expect(view.result.current.loaded.detail?.version).toBe(4);
    expect(ids(view)).toEqual(['a', 'b']);
  });

  it('removes a member and updates the mention handles', async () => {
    const view = await setup();
    view.api.getRoom.mockResolvedValue({ ...ROOM, members: [member('a')] });
    await act(() => view.result.current.membership.remove('b'));
    expect(view.api.removeRoomMember).toHaveBeenCalledWith('r1', 'b');
    expect(ids(view)).toEqual(['a']);
    expect(view.result.current.handles).toEqual(['a-bot']);
    expect(view.result.current.membership.announcement).toBe('@b-bot removed');
  });

  it('changes the lead with the room version and reports the new room', async () => {
    const view = await setup();
    await act(() => view.result.current.membership.setLead('b'));
    expect(view.api.updateRoom).toHaveBeenCalledWith('r1', 3, { lead_agent_id: 'b' });
    expect(view.result.current.loaded.detail).toMatchObject({ lead_agent_id: 'b', version: 4 });
    expect(view.onRoomChange).toHaveBeenCalledWith(expect.objectContaining({ version: 4 }));
    expect(view.result.current.membership.announcement).toBe('@b-bot is now the lead');
    await act(() => view.result.current.membership.setLead(null));
    expect(view.api.updateRoom).toHaveBeenLastCalledWith('r1', 4, { lead_agent_id: null });
    expect(view.result.current.loaded.detail?.lead_agent_id).toBeNull();
  });

  it('toggles the wake mode', async () => {
    const view = await setup();
    await act(() => view.result.current.membership.setWake('b', 'all'));
    expect(view.api.putRoomMember).toHaveBeenCalledWith('r1', 'b', 'all');
    expect(view.result.current.loaded.detail?.members[1]?.wake).toBe('all');
  });

  it('reverts a failed change and offers a retry that saves it', async () => {
    const view = await setup();
    view.api.removeRoomMember.mockRejectedValueOnce(new ApiError(503, 'unknown'));
    view.api.getRoom.mockResolvedValue({ ...ROOM, members: [member('a')] });
    await act(() => view.result.current.membership.remove('b'));
    expect(ids(view)).toEqual(['a', 'b']);
    expect(view.result.current.membership.announcement).toBe("Couldn't save");
    const retry = view.result.current.membership.failed.get('b');
    expect(retry).toBeDefined();
    await act(async () => retry?.());
    await waitFor(() => expect(ids(view)).toEqual(['a']));
    expect(view.result.current.membership.failed.size).toBe(0);
  });

  it('reverts a failed wake change and a failed lead change', async () => {
    const view = await setup();
    view.api.putRoomMember.mockRejectedValueOnce(new ApiError(500, 'unknown'));
    await act(() => view.result.current.membership.setWake('b', 'all'));
    expect(view.result.current.loaded.detail?.members[1]?.wake).toBe('mention');
    view.api.updateRoom.mockRejectedValueOnce(new ApiError(500, 'unknown'));
    await act(() => view.result.current.membership.setLead('b'));
    expect(view.result.current.loaded.detail?.lead_agent_id).toBe('a');
    expect(view.result.current.membership.failed.has('b')).toBe(true);
  });

  it('words the cap message from the member cap', () => {
    expect(MEMBER_LIMIT_NOTICE).toBe('Rooms hold up to 8 agents');
  });

  it('shows the cap message on member_limit and refetches the room', async () => {
    const view = await setup();
    view.api.putRoomMember.mockRejectedValueOnce(conflict('member_limit'));
    await act(() => view.result.current.membership.add(['c']));
    expect(ids(view)).toEqual(['a', 'b']);
    expect(view.result.current.membership.notice).toBe(MEMBER_LIMIT_NOTICE);
    expect(view.api.getRoom).toHaveBeenCalledTimes(1);
    expect(view.result.current.membership.failed.size).toBe(0);
  });

  it('removes the lead and refetches the room so the promoted lead shows', async () => {
    const view = await setup();
    view.api.getRoom.mockResolvedValue({ ...ROOM, lead_agent_id: 'b', members: [member('b')] });
    await act(() => view.result.current.membership.remove('a'));
    expect(view.api.removeRoomMember).toHaveBeenCalledWith('r1', 'a');
    expect(view.api.getRoom).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(view.result.current.loaded.detail?.lead_agent_id).toBe('b'));
    expect(ids(view)).toEqual(['b']);
    expect(view.result.current.membership.notice).toBe('');
  });

  it('drops the row and refetches when the agent is gone (404)', async () => {
    const view = await setup();
    view.api.putRoomMember.mockRejectedValueOnce(new ApiError(404, 'not_found', 'not_found'));
    view.api.getRoom.mockResolvedValue({ ...ROOM, members: [member('a')] });
    await act(() => view.result.current.membership.setWake('b', 'all'));
    expect(ids(view)).toEqual(['a']);
    expect(view.api.getRoom).toHaveBeenCalledTimes(1);
    expect(view.result.current.membership.failed.size).toBe(0);
  });

  it('does not add an agent that is already a member', async () => {
    const view = await setup();
    await act(() => view.result.current.membership.add(['b']));
    expect(view.api.putRoomMember).not.toHaveBeenCalled();
  });

  it('signs out on 401 and reverts', async () => {
    const view = await setup();
    view.api.removeRoomMember.mockRejectedValueOnce(new ApiError(401, 'unauthorized'));
    await act(() => view.result.current.membership.remove('b'));
    expect(view.onUnauthorized).toHaveBeenCalled();
    expect(ids(view)).toEqual(['a', 'b']);
  });
});
