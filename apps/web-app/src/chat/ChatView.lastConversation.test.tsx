import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { Room } from '@magnet/api-contract';
import { ApiError, type Agent, type Api } from '../api';
import type { StreamHandlers } from '../stream';
import { readFixture } from '../test/contractFixtures';
import { ChatView, type ChatViewProps } from './ChatView';
import { readLastConversation, writeLastConversation } from './lastConversation';
import { loadIds, saveIds } from './railPrefs';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active', version: 3 };
const BOLT: Agent = { id: 'A2', handle: 'bolt', status: 'active', version: 3 };
const ROOM: Room = {
  id: 'R1',
  title: 'Launch room',
  lead_agent_id: null,
  archived_at: null,
  version: 1,
  created_at: '2026-01-01T00:00:00.000Z',
};
const OTHER: Room = { ...ROOM, id: 'R2', title: 'Other room' };
const DETAIL = { ...ROOM, members: [] };
const ARCHIVED = '2026-02-01T00:00:00.000Z';
const GONE = new ApiError(404, 'not_found');
const DOWN = new ApiError(500, 'unknown');

function fakeApi(rooms: Room[] = [ROOM], overrides: Record<string, jest.Mock> = {}) {
  return {
    listModels: jest.fn().mockResolvedValue(readFixture('list-models.ok.json')),
    getLatestThreadEvents: jest
      .fn()
      .mockResolvedValue({ events: [], prevBefore: null, openTasks: [] }),
    listAgentThreads: jest.fn().mockResolvedValue({ threads: [] }),
    listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
    listRooms: jest.fn().mockResolvedValue({ rooms, nextPageToken: '' }),
    getRoom: jest.fn().mockResolvedValue(DETAIL),
    ...overrides,
  };
}

/** A room check that stays open until the test settles it; later calls (members) resolve. */
function deferredRoom() {
  let resolve: (value: unknown) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const first = new Promise((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  const getRoom = jest.fn().mockResolvedValue(DETAIL).mockReturnValueOnce(first);
  return {
    getRoom,
    succeed: () => act(async () => resolve(DETAIL)),
    fail: (error: unknown) => act(async () => reject(error)),
  };
}

/** A stream whose first subscriber (the rail) can be sent an agent reply. */
function replyStream() {
  const subscribers: StreamHandlers[] = [];
  const stream: ChatViewProps['stream'] = (handlers) => {
    subscribers.push(handlers);
    return () => undefined;
  };
  const reply = (agentId: string) =>
    act(async () => {
      subscribers[0].onEvent({ id: 'E1', type: 'agent.reply', payload: { agentId } });
    });
  return { stream, reply };
}

async function renderChat(api = fakeApi(), extra: Partial<ChatViewProps> = {}) {
  const onUnauthorized = jest.fn();
  const element = (more: Partial<ChatViewProps>) => (
    <ChatView
      agents={[ATLAS, BOLT]}
      api={api as unknown as Api}
      stream={() => () => undefined}
      newId={() => 'ID'}
      stepUp={jest.fn()}
      onUnauthorized={onUnauthorized}
      storageScope="ann"
      {...more}
    />
  );
  const view = await act(async () => render(element(extra)));
  const update = (more: Partial<ChatViewProps>) =>
    act(async () => view.rerender(element({ ...extra, ...more })));
  return { api, onUnauthorized, update, unmount: view.unmount };
}

const rail = () => within(screen.getByRole('navigation', { name: 'Agents' }));
const click = (name: RegExp) =>
  act(async () => {
    fireEvent.click(rail().getByRole('button', { name }));
  });
const agentOpen = (handle: string) =>
  screen.queryByRole('heading', { name: `@${handle}` }) !== null;
const loading = () => screen.queryByText('Loading messages…') !== null;
const composer = () => screen.queryByRole('textbox');
const unread = () => loadIds('unread', 'ann');
const roomOpen = () => screen.queryByRole('region', { name: 'Room Launch room' }) !== null;
const stored = () => readLastConversation('ann');
const rememberRoom = () => writeLastConversation('ann', { type: 'room', id: 'R1' });
const rememberBolt = () => writeLastConversation('ann', { type: 'agent', id: 'A2' });

beforeEach(() => window.localStorage.clear());
afterEach(() => delete (window as { matchMedia?: unknown }).matchMedia);

describe('ChatView remembers the last conversation', () => {
  it('restores the selected agent after a refresh', async () => {
    const first = await renderChat();
    await click(/^@bolt/);
    first.unmount();
    await renderChat();
    expect(agentOpen('bolt')).toBe(true);
  });

  it('restores a remembered agent that is hidden from the rail', async () => {
    saveIds('hidden', 'ann', ['A2']);
    rememberBolt();
    await renderChat();
    expect(agentOpen('bolt')).toBe(true);
  });

  it('falls back to the default when the remembered agent is no longer listed', async () => {
    writeLastConversation('ann', { type: 'agent', id: 'A9' });
    await renderChat(fakeApi(), { archivedAgents: [{ ...BOLT, id: 'A9', status: 'archived' }] });
    expect(agentOpen('atlas')).toBe(true);
  });

  it('does not restore another user’s conversation', async () => {
    writeLastConversation('bob', { type: 'agent', id: 'A2' });
    await renderChat();
    expect(agentOpen('atlas')).toBe(true);
    expect(readLastConversation('bob')).toEqual({ type: 'agent', id: 'A2' });
  });

  it('shows a placeholder without a composer or panel while the room is checked', async () => {
    rememberRoom();
    const check = deferredRoom();
    await renderChat(fakeApi([ROOM], { getRoom: check.getRoom }));
    expect(screen.getByText('Loading messages…').closest('[role="status"]')).not.toBeNull();
    expect(composer()).toBeNull();
    expect(agentOpen('atlas')).toBe(false);
    expect(rail().getByRole('button', { name: /^@atlas/ })).not.toHaveAttribute('aria-current');
    fireEvent.keyDown(document, { key: 'I', ctrlKey: true, shiftKey: true });
    expect(document.getElementById('agent-panel')).toBeNull();
    expect(check.getRoom).toHaveBeenCalledTimes(1);
    expect(stored()).toEqual({ type: 'room', id: 'R1' });
    await check.succeed();
    expect(loading()).toBe(false);
    expect(roomOpen()).toBe(true);
    expect(stored()).toEqual({ type: 'room', id: 'R1' });
  });

  it('keeps the way to the rail on a phone while the room is checked', async () => {
    window.matchMedia = jest.fn().mockImplementation(() => ({
      matches: true,
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    }));
    rememberRoom();
    await renderChat(fakeApi([ROOM], { getRoom: deferredRoom().getRoom }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Open agent list' }));
    });
    await click(/^@bolt/);
    expect(agentOpen('bolt')).toBe(true);
    expect(loading()).toBe(false);
  });

  it('opens the checked room even when the rooms list fails to load', async () => {
    rememberRoom();
    await renderChat(fakeApi([], { listRooms: jest.fn().mockRejectedValue(DOWN) }));
    expect(loading()).toBe(false);
    expect(roomOpen()).toBe(true);
    expect(rail().getByRole('button', { name: /Launch room/ })).toBeInTheDocument();
  });

  it('restores an archived room, and only once', async () => {
    rememberRoom();
    const archived = { ...ROOM, archived_at: ARCHIVED };
    const getRoom = jest.fn().mockResolvedValue({ ...archived, members: [] });
    const { update } = await renderChat(fakeApi([archived], { getRoom }));
    expect(roomOpen()).toBe(true);
    await click(/^@bolt/);
    await update({});
    expect(agentOpen('bolt')).toBe(true);
    expect(stored()).toEqual({ type: 'agent', id: 'A2' });
  });

  it('keeps the fallback agent unread through a pending and restored room', async () => {
    rememberRoom();
    saveIds('unread', 'ann', ['A1']);
    const check = deferredRoom();
    const { stream, reply } = replyStream();
    await renderChat(fakeApi([ROOM], { getRoom: check.getRoom }), { stream });
    expect(unread()).toEqual(['A1']);
    await check.succeed();
    expect(roomOpen()).toBe(true);
    expect(unread()).toEqual(['A1']);
    await click(/^@atlas/);
    expect(unread()).toEqual([]);
    await reply('A1');
    expect(unread()).toEqual([]);
  });

  it.each(['while the room is checked', 'in the restored room'])(
    'marks a reply of the fallback agent unread %s',
    async (when) => {
      rememberRoom();
      const check = deferredRoom();
      const { stream, reply } = replyStream();
      await renderChat(fakeApi([ROOM, OTHER], { getRoom: check.getRoom }), { stream });
      if (when === 'in the restored room') await check.succeed();
      await reply('A1');
      expect(unread()).toEqual(['A1']);
      await click(/Other room/);
      expect(unread()).toEqual(['A1']);
    },
  );

  it('marks the fallback agent read once a failed check shows it', async () => {
    rememberRoom();
    saveIds('unread', 'ann', ['A1']);
    const check = deferredRoom();
    await renderChat(fakeApi([ROOM], { getRoom: check.getRoom }));
    expect(unread()).toEqual(['A1']);
    await check.fail(DOWN);
    expect(agentOpen('atlas')).toBe(true);
    expect(unread()).toEqual([]);
  });

  it.each<[string, RegExp, () => boolean]>([
    ['another agent', /^@bolt/, () => agentOpen('bolt')],
    ['the fallback agent', /^@atlas/, () => agentOpen('atlas')],
    ['another room', /Other room/, () => screen.queryByRole('region', { name: /Other/ }) !== null],
  ])('keeps a click on %s made while the room was checked', async (_name, row, shown) => {
    rememberRoom();
    const check = deferredRoom();
    await renderChat(fakeApi([ROOM, OTHER], { getRoom: check.getRoom }));
    await click(row);
    const chosen = stored();
    expect(shown()).toBe(true);
    await check.succeed();
    expect(shown()).toBe(true);
    expect(roomOpen()).toBe(false);
    expect(stored()).toEqual(chosen);
  });

  it('ignores a late failure after an open-agent request', async () => {
    rememberRoom();
    const check = deferredRoom();
    const { update, onUnauthorized } = await renderChat(
      fakeApi([ROOM], { getRoom: check.getRoom }),
    );
    await update({ openAgent: { id: 'A2', nonce: 1 } });
    expect(agentOpen('bolt')).toBe(true);
    await check.fail(new ApiError(401, 'unauthorized'));
    expect(onUnauthorized).not.toHaveBeenCalled();
    expect(stored()).toEqual({ type: 'agent', id: 'A2' });
  });

  it('forgets a room that no longer exists and shows the default agent', async () => {
    rememberRoom();
    await renderChat(fakeApi([], { getRoom: jest.fn().mockRejectedValue(GONE) }));
    expect(loading()).toBe(false);
    expect(agentOpen('atlas')).toBe(true);
    expect(composer()).not.toBeNull();
    expect(stored()).toBeUndefined();
  });

  it.each<[string, jest.Mock | undefined]>([
    ['the check fails', jest.fn().mockRejectedValue(DOWN)],
    ['the client has no getRoom', undefined],
  ])('keeps the remembered room until a navigation when %s', async (_name, getRoom) => {
    rememberRoom();
    await renderChat(fakeApi([ROOM], { getRoom: getRoom as jest.Mock }));
    expect(loading()).toBe(false);
    expect(agentOpen('atlas')).toBe(true);
    expect(stored()).toEqual({ type: 'room', id: 'R1' });
    await click(/^@bolt/);
    expect(stored()).toEqual({ type: 'agent', id: 'A2' });
  });

  it('reports an expired session found while checking the room', async () => {
    rememberRoom();
    const getRoom = jest.fn().mockRejectedValue(new ApiError(401, 'unauthorized'));
    const { onUnauthorized } = await renderChat(fakeApi([ROOM], { getRoom }));
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(getRoom).toHaveBeenCalledTimes(1);
    expect(loading()).toBe(false);
    expect(stored()).toEqual({ type: 'room', id: 'R1' });
  });

  it.each(['focus', 'resume'] as const)(
    'lets an approval %s win over the remembered room',
    async (prop) => {
      rememberRoom();
      const target = { threadId: 'TH1', approvalId: 'AP1', agentId: 'A2' };
      const { api } = await renderChat(fakeApi(), { [prop]: target });
      expect(api.getRoom).not.toHaveBeenCalled();
      expect(agentOpen('bolt')).toBe(true);
      expect(roomOpen()).toBe(false);
    },
  );

  it('lets an approval focus win over the remembered agent', async () => {
    rememberBolt();
    await renderChat(fakeApi(), {
      focus: { threadId: 'TH1', approvalId: 'AP1', agentId: 'A1' } as never,
    });
    expect(agentOpen('atlas')).toBe(true);
  });

  it('stores rooms, agents and open-agent requests as they are opened', async () => {
    const { update } = await renderChat();
    await click(/Launch room/);
    expect(stored()).toEqual({ type: 'room', id: 'R1' });
    await click(/^@atlas/);
    expect(stored()).toEqual({ type: 'agent', id: 'A1' });
    await update({ openAgent: { id: 'A2', nonce: 1 } });
    expect(stored()).toEqual({ type: 'agent', id: 'A2' });
  });
});
