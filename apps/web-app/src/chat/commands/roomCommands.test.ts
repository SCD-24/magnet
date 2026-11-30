import type { Room } from '@magnet/api-contract';
import { ApiError, type Agent } from '../../api';
import { makeApi } from '../../test/appApi-harness';
import { ARCHIVE_CONFLICT_TEXT } from '../roomAnnouncement';
import { EMPTY_TITLE_TEXT, LONG_TITLE_TEXT } from '../RenameRoomDialog';
import { MEMBER_LIMIT_NOTICE } from '../useRoomMembership';
import { parseInput } from './parse';
import { createRegistry } from './registry';
import { RUN_AGAIN_TEXT, TRY_AGAIN_TEXT } from './roomCommandSupport';
import { roomCommands } from './roomCommands';
import type { NoticeCard, RoomCommandContext } from './types';

const agent = (id: string, handle: string, status = 'ready'): Agent => ({ id, handle, status });
const dev = agent('A1', 'dev');
const ops = agent('A2', 'ops');
const qa = agent('A3', 'qa');
const old = agent('A4', 'old', 'archived');

const room: Room = {
  id: 'R1',
  title: 'Planning',
  lead_agent_id: dev.id,
  archived_at: null,
  version: 3,
  created_at: '2026-01-01T00:00:00Z',
};
const fresh: Room = { ...room, version: 4 };
const conflict = new ApiError(409, 'conflict', 'version_conflict', { room: fresh });

const registry = createRegistry(roomCommands);
const PAUSE = { id: 'P1', correlationId: 'P1' };
const PAUSE_EFFECT =
  'Running work finishes and may still ask for approval; new messages wait until /resume.';

function setup(over: Partial<Room> = {}) {
  const api = makeApi([dev, ops]);
  api.getRoom = jest.fn().mockResolvedValue(fresh);
  api.updateRoom = jest.fn().mockResolvedValue(fresh);
  api.putRoomMember = jest.fn().mockResolvedValue({});
  api.removeRoomMember = jest.fn().mockResolvedValue(undefined);
  api.pauseRoom = jest.fn().mockResolvedValue({ pause: PAUSE, alreadyPaused: false });
  api.resumeRoomPause = jest
    .fn()
    .mockResolvedValue({ resumedAgentIds: [], skippedAgentIds: [], alreadyResumed: false });
  const notify = jest.fn<void, [NoticeCard]>();
  const onRoomChange = jest.fn();
  const ctx = {
    surface: 'room',
    room: { ...room, ...over },
    members: [dev, ops],
    agents: [dev, ops, qa, old],
    threadId: room.id,
    api,
    notify,
    withdraw: jest.fn(),
    onRoomChange,
  } as unknown as RoomCommandContext;
  const send = async (input: string): Promise<void> => {
    const parsed = parseInput(input);
    if (parsed.kind !== 'command') throw new Error('not a command');
    await registry.find(parsed.name, 'room')?.run(ctx, parsed.args);
  };
  const titles = () => notify.mock.calls.map(([card]) => card.title);
  const last = () => notify.mock.calls[notify.mock.calls.length - 1]?.[0];
  /** Presses the confirmation button of the first card and lets its calls settle. */
  const confirm = async (): Promise<void> => {
    notify.mock.calls[0]?.[0].actions?.[0]?.run();
    for (let tick = 0; tick < 5; tick += 1) await Promise.resolve();
  };
  return { api, ctx, notify, onRoomChange, send, titles, last, confirm, withdraw: ctx.withdraw };
}

describe('roomCommands', () => {
  it('are offered in rooms only and refuse a 1:1 context', async () => {
    expect(registry.list('chat')).toEqual([]);
    expect(registry.list('room').map((c) => c.name)).toEqual([
      'invite',
      'remove',
      'members',
      'lead',
      'rename',
      'archive',
      'pause',
      'resume',
    ]);
    const { ctx, api, titles } = setup();
    const chat = { ...ctx, surface: 'chat' } as unknown as RoomCommandContext;
    await roomCommands[0]?.run(chat, { handle: 'qa', text: '', raw: '@qa' });
    expect(titles()).toEqual(['/invite works in rooms only']);
    expect(api.putRoomMember).not.toHaveBeenCalled();
  });

  it.each(['/invite', '/remove qa', '/lead @ops now'])('shows usage for "%s"', async (input) => {
    const { send, last } = setup();
    await send(input);
    expect(last()?.title).toMatch(/^Usage: \//);
  });
});

describe('/invite', () => {
  it('adds the agent by any-case handle and refreshes the room', async () => {
    const { send, api, titles, onRoomChange } = setup();
    await send('/invite @QA');
    expect(api.putRoomMember).toHaveBeenCalledWith('R1', qa.id, 'mention');
    expect(titles()).toEqual(['@qa added']);
    expect(onRoomChange).toHaveBeenCalledWith(fresh);
  });

  it.each([
    ['/invite @nobody', 'No agent named @nobody'],
    ['/invite @dev', '@dev is already in this room'],
    ['/invite @old', '@old is archived and cannot be invited'],
  ])('refuses "%s"', async (input, title) => {
    const { send, api, titles } = setup();
    await send(input);
    expect(titles()).toEqual([title]);
    expect(api.putRoomMember).not.toHaveBeenCalled();
  });

  it.each([
    [new ApiError(409, 'conflict', 'member_limit'), MEMBER_LIMIT_NOTICE],
    [new ApiError(401, 'unauthorized'), 'Your session expired. Sign in again.'],
    [new Error('offline'), TRY_AGAIN_TEXT],
  ])('explains a failure', async (error, body) => {
    const { send, api, last } = setup();
    api.putRoomMember.mockRejectedValue(error);
    await send('/invite @qa');
    expect(last()).toEqual({ title: "Couldn't invite @qa", body, tone: 'error' });
  });

  it('still reports success when the refresh fails', async () => {
    const { send, api, titles, onRoomChange } = setup();
    api.getRoom.mockRejectedValue(new Error('offline'));
    await send('/invite @qa');
    expect(titles()).toEqual(['@qa added']);
    expect(onRoomChange).not.toHaveBeenCalled();
  });
});

describe('/remove', () => {
  it('removes only after confirmation, once', async () => {
    const { send, api, titles, confirm, onRoomChange } = setup();
    await send('/remove @Ops');
    expect(api.removeRoomMember).not.toHaveBeenCalled();
    await confirm();
    await confirm();
    expect(api.removeRoomMember.mock.calls).toEqual([['R1', ops.id]]);
    expect(titles()).toEqual(['Remove @ops from this room?', '@ops removed']);
    expect(onRoomChange).toHaveBeenCalledWith(fresh);
  });

  it('can be confirmed again after a failure', async () => {
    const { send, api, confirm } = setup();
    api.removeRoomMember.mockRejectedValueOnce(new Error('offline'));
    await send('/remove @ops');
    await confirm();
    await confirm();
    expect(api.removeRoomMember).toHaveBeenCalledTimes(2);
  });

  it('refuses an agent outside the room', async () => {
    const { send, titles } = setup();
    await send('/remove @qa');
    expect(titles()).toEqual(['@qa is not in this room']);
  });
});

describe('/members', () => {
  it('lists the members and marks the lead', async () => {
    const { send, last } = setup();
    await send('/members');
    expect(last()?.title).toBe('Members (2)');
    expect(last()?.items?.map((item) => item.label)).toEqual(['@dev', '@ops']);
    expect(last()?.items?.[0]?.detail).toMatch(/\(lead\)$/);
    expect(last()?.items?.[1]?.detail).not.toMatch(/lead/);
  });

  it('says when the room is empty', async () => {
    const { ctx, send, titles } = setup();
    Object.assign(ctx, { members: [] });
    await send('/members');
    expect(titles()).toEqual(['This room has no agents']);
  });
});

describe('/lead', () => {
  it('sets the lead against the room version', async () => {
    const { send, api, onRoomChange, titles } = setup();
    await send('/lead @ops');
    expect(api.updateRoom).toHaveBeenCalledWith('R1', 3, { lead_agent_id: ops.id });
    expect(onRoomChange).toHaveBeenCalledWith(fresh);
    expect(titles()).toEqual(['@ops is now the lead']);
  });

  it('does nothing for the current lead', async () => {
    const { send, api } = setup();
    await send('/lead @dev');
    expect(api.updateRoom).not.toHaveBeenCalled();
  });

  it('hands over the fresh room on a version conflict', async () => {
    const { send, api, onRoomChange, last } = setup();
    api.updateRoom.mockRejectedValue(conflict);
    await send('/lead @ops');
    expect(onRoomChange).toHaveBeenCalledWith(fresh);
    expect(last()?.body).toBe(ARCHIVE_CONFLICT_TEXT);
  });
});

describe('/rename', () => {
  it('keeps a leading @ and joins lines', async () => {
    const { send, api, onRoomChange } = setup();
    await send('/rename @dev  corner\n two ');
    expect(api.updateRoom).toHaveBeenCalledWith('R1', 3, { title: '@dev  corner two' });
    expect(onRoomChange).toHaveBeenCalledWith(fresh);
  });

  it.each([
    ['/rename   ', EMPTY_TITLE_TEXT],
    [`/rename ${'x'.repeat(81)}`, LONG_TITLE_TEXT],
    ['/rename Planning', 'The room already has that name'],
  ])('does not save "%s"', async (input, title) => {
    const { send, api, titles } = setup();
    await send(input);
    expect(titles()).toEqual([title]);
    expect(api.updateRoom).not.toHaveBeenCalled();
  });
});

describe('/archive', () => {
  it('archives only after confirmation', async () => {
    const { send, api, confirm, onRoomChange } = setup();
    await send('/archive');
    expect(api.updateRoom).not.toHaveBeenCalled();
    await confirm();
    expect(api.updateRoom).toHaveBeenCalledWith('R1', 3, { archived: true });
    expect(onRoomChange).toHaveBeenCalledWith(fresh);
  });

  it('clears a stale card on a version conflict and shows the fresh room', async () => {
    const { send, api, confirm, last, notify, withdraw, onRoomChange } = setup();
    api.updateRoom.mockRejectedValue(conflict);
    await send('/archive');
    await confirm();
    expect(withdraw).toHaveBeenCalledWith(notify.mock.calls[0]?.[0]);
    expect(onRoomChange).toHaveBeenCalledWith(fresh);
    expect(last()?.body).toBe(ARCHIVE_CONFLICT_TEXT);
    await confirm();
    expect(api.updateRoom).toHaveBeenCalledTimes(1);
  });

  it('refetches the room when a 409 carries none', async () => {
    const { send, api, confirm, last, withdraw, onRoomChange } = setup();
    api.updateRoom.mockRejectedValue(new ApiError(409, 'conflict', 'other'));
    await send('/archive');
    await confirm();
    expect(withdraw).toHaveBeenCalled();
    expect(api.getRoom).toHaveBeenCalledWith('R1');
    expect(onRoomChange).toHaveBeenCalledWith(fresh);
    expect(last()?.body).toBe(RUN_AGAIN_TEXT);
  });

  it('does not ask for an archived room', async () => {
    const { send, last } = setup({ archived_at: '2026-01-02T00:00:00Z' });
    await send('/archive');
    expect(last()).toEqual({ title: 'This room is already archived' });
  });
});

describe('/pause', () => {
  it('pauses only after confirmation and says what pausing does', async () => {
    const { send, api, confirm, titles, last } = setup();
    await send('/pause');
    expect(api.pauseRoom).not.toHaveBeenCalled();
    expect(last()?.body).toBe(PAUSE_EFFECT);
    await confirm();
    await confirm();
    expect(api.pauseRoom.mock.calls).toEqual([['R1']]);
    expect(titles()).toEqual(['Pause Planning?', 'Room paused']);
    expect(last()?.body).toBe(PAUSE_EFFECT);
  });

  it('says so without asking when the room detail already has a pause', async () => {
    const { send, api, titles } = setup();
    api.getRoom.mockResolvedValue({ ...fresh, members: [], active_pause: PAUSE });
    await send('/pause');
    expect(titles()).toEqual(['This room is already paused']);
    expect(api.pauseRoom).not.toHaveBeenCalled();
  });

  it('says so when the server answers a pause already in force', async () => {
    const { send, api, confirm, last } = setup();
    api.pauseRoom.mockResolvedValue({ pause: PAUSE, alreadyPaused: true });
    await send('/pause');
    await confirm();
    expect(last()?.title).toBe('This room is already paused');
  });

  it('refuses an archived room, before and after confirmation', async () => {
    const archived = setup({ archived_at: '2026-01-02T00:00:00Z' });
    await archived.send('/pause');
    expect(archived.last()).toEqual({ title: 'This room is archived', tone: 'error' });
    expect(archived.api.getRoom).not.toHaveBeenCalled();
    const { send, api, confirm, last, onRoomChange } = setup();
    api.pauseRoom.mockRejectedValue(new ApiError(409, 'conflict', 'room_archived'));
    await send('/pause');
    await confirm();
    expect(last()).toMatchObject({ title: 'This room is archived', tone: 'error' });
    expect(onRoomChange).toHaveBeenCalledWith(fresh);
  });

  it('reports any other failure', async () => {
    const { send, api, confirm, last } = setup();
    api.pauseRoom.mockRejectedValue(new Error('offline'));
    await send('/pause');
    await confirm();
    expect(last()).toEqual({
      title: "Couldn't pause the room",
      body: TRY_AGAIN_TEXT,
      tone: 'error',
    });
  });
});

describe('/resume', () => {
  const event = (id: string, type: string, correlationId: string, reason = 'hop_limit') => ({
    id,
    type,
    payload: { threadId: 'R1', correlationId, reason },
  });
  const history = (...events: object[]) => ({ events, prevBefore: null, openTasks: [] });

  it('resumes the newest open hop-limit pause and names skipped agents', async () => {
    const { send, api, last } = setup();
    api.getLatestThreadEvents.mockResolvedValue(
      history(
        event('1', 'agent.message.dropped', 'K1'),
        event('2', 'agent.message.dropped', 'K2'),
        event('3', 'agent.message.dropped', 'K3'),
        event('4', 'room.pause_resumed', 'K3'),
        event('5', 'agent.message.dropped', 'K4', 'wake_limit'),
      ),
    );
    api.resumeRoomPause.mockResolvedValue({
      resumedAgentIds: [],
      skippedAgentIds: [qa.id],
      alreadyResumed: false,
    });
    await send('/resume');
    expect(api.resumeRoomPause).toHaveBeenCalledWith('R1', 'K2');
    expect(last()?.items?.[0]?.label).toBe('@qa');
  });

  it('resumes the user pause of the room detail before any hop-limit pause', async () => {
    const { send, api, titles } = setup();
    api.getRoom.mockResolvedValue({ ...fresh, members: [], active_pause: PAUSE });
    api.getLatestThreadEvents.mockResolvedValue(history(event('1', 'agent.message.dropped', 'K1')));
    await send('/resume');
    expect(api.resumeRoomPause).toHaveBeenCalledWith('R1', 'P1');
    expect(api.getLatestThreadEvents).not.toHaveBeenCalled();
    expect(titles()).toEqual(['Room resumed']);
  });

  it('says when nothing is paused', async () => {
    const { send, api, titles } = setup();
    await send('/resume');
    expect(titles()).toEqual(['Nothing to resume']);
    expect(api.resumeRoomPause).not.toHaveBeenCalled();
  });

  it('reports a failed history read', async () => {
    const { send, api, titles } = setup();
    api.getLatestThreadEvents.mockRejectedValue(new Error('offline'));
    await send('/resume');
    expect(titles()).toEqual(["Couldn't resume the room"]);
  });
});
