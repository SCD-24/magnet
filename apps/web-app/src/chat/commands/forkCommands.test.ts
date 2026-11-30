import { ApiError, type ApiEvent } from '../../api';
import { getAway, markOpenChat, resetAway, setChatCovered } from '../awayNotice';
import { lastCard, roomContext, run } from './commandContext-harness';
import {
  forkCommands,
  KEEPS_MESSAGE_TEXT,
  KEEPS_REPLY_TEXT,
  NO_FORK_POINT_TEXT,
  NOT_UNDONE_TEXT,
} from './forkCommands';
import { FILES_ATTACHED_TITLE } from './threadCommandSupport';
import { chatWithThreads, threadState } from './threadCommands-harness';
import type { NoticeCard } from './types';

const FORK_LINK = { agentId: 'A1', threadId: 'FORK', messageId: '' };

function ev(id: string, type: string, payload: Record<string, unknown>): ApiEvent {
  return {
    id,
    type,
    payload: { threadId: 'TH1', ...payload },
    occurred_at: '2026-11-30T10:00:00Z',
  };
}

const PAGE = [
  ev('E1', 'message.received', { text: 'first question' }),
  ev('E2', 'task.created', { taskId: 'K1' }),
  ev('E3', 'agent.reply', { text: 'first answer', agentId: 'A1' }),
  ev('E4', 'message.received', { text: 'aside', side: true }),
  ev('E5', 'message.received', { text: 'second question' }),
];

function withPage(events: ApiEvent[]) {
  const setup = chatWithThreads();
  const page = { events, prevBefore: null, openTasks: [] };
  setup.ctx.api.getLatestThreadEvents.mockResolvedValue(page);
  return setup;
}

function press(card: NoticeCard, label: string): void {
  card.actions?.find((action) => action.label === label)?.run();
}

const settle = () => new Promise(process.nextTick);

describe('/fork', () => {
  it('forks at the latest message (side questions left out) and opens the new chat', async () => {
    const { ctx, threads } = withPage(PAGE);
    await run(forkCommands, 'fork', ctx);
    expect(threads.forkThread).toHaveBeenCalledWith('TH1', { agentId: 'A1', atMessageId: 'E5' });
    expect(ctx.navigation.openAgentChat).toHaveBeenCalledWith(FORK_LINK);
  });

  it("forks at the message a reply's 'Fork from here' names", async () => {
    const { ctx, threads } = withPage(PAGE);
    await run(forkCommands, 'fork', ctx, { text: 'E3', raw: 'E3' });
    expect(threads.forkThread).toHaveBeenCalledWith('TH1', { agentId: 'A1', atMessageId: 'E3' });
    expect(ctx.api.getLatestThreadEvents).not.toHaveBeenCalled();
  });

  it('says when there is nothing to fork from', async () => {
    const { ctx, threads } = withPage([]);
    await run(forkCommands, 'fork', ctx);
    expect(lastCard(ctx).title).toBe(NO_FORK_POINT_TEXT);
    expect(threads.forkThread).not.toHaveBeenCalled();
  });

  it('reports a refused fork and stays', async () => {
    const { ctx, threads } = withPage(PAGE);
    threads.forkThread.mockRejectedValue(new ApiError(404, 'not_found'));
    await run(forkCommands, 'fork', ctx);
    expect(lastCard(ctx)).toMatchObject({ title: "Couldn't fork this chat", tone: 'error' });
    expect(ctx.navigation.openAgentChat).not.toHaveBeenCalled();
  });

  it('marks the chat as leaving from the start of /fork until it settles', async () => {
    const { ctx, threads } = withPage(PAGE);
    const end = jest.fn();
    ctx.beginLeaving.mockReturnValue(end);
    threads.forkThread.mockImplementation(() => {
      expect(end).not.toHaveBeenCalled();
      return Promise.resolve({ threadId: 'FORK' });
    });
    await run(forkCommands, 'fork', ctx);
    expect(ctx.beginLeaving).toHaveBeenCalledWith('fork');
    expect(end).toHaveBeenCalledTimes(1);
  });

  it('does not mark the chat as leaving when files are attached and nothing runs', async () => {
    const { ctx } = withPage(PAGE);
    ctx.attachedFiles.mockReturnValue(1);
    await run(forkCommands, 'fork', ctx);
    expect(ctx.beginLeaving).not.toHaveBeenCalled();
  });

  it('refuses while files are attached: the new chat would not have them', async () => {
    const { ctx, threads } = withPage(PAGE);
    ctx.attachedFiles.mockReturnValue(1);
    await run(forkCommands, 'fork', ctx);
    expect(threads.forkThread).not.toHaveBeenCalled();
    expect(lastCard(ctx).title).toBe(FILES_ATTACHED_TITLE);
  });

  it('is not offered in rooms', async () => {
    const ctx = roomContext();
    await run(forkCommands, 'fork', ctx);
    expect(lastCard(ctx).title).toBe('/fork works in 1:1 chats only');
  });
});

describe('/rewind', () => {
  it('lists the messages newest first and says truthfully what each rewind keeps', async () => {
    const { ctx } = withPage(PAGE);
    await run(forkCommands, 'rewind', ctx);
    const items = lastCard(ctx).items ?? [];
    expect(items.map((item) => item.label)).toEqual([
      'second question',
      'first answer',
      'first question',
    ]);
    expect(items[0]?.detail).toMatch(/^You, /);
    items[1]?.run?.();
    expect(lastCard(ctx).body).toContain(KEEPS_REPLY_TEXT);
    items[2]?.run?.();
    const confirm = lastCard(ctx);
    expect(confirm.body).toContain(KEEPS_MESSAGE_TEXT);
    expect(confirm.body).toContain(NOT_UNDONE_TEXT);
  });

  it('once confirmed, forks at the message, archives this chat and opens the new one', async () => {
    const { ctx, threads } = withPage(PAGE);
    await run(forkCommands, 'rewind', ctx);
    lastCard(ctx).items?.[2]?.run?.();
    expect(threads.forkThread).not.toHaveBeenCalled();
    press(lastCard(ctx), 'Rewind');
    await settle();
    expect(threads.forkThread).toHaveBeenCalledWith('TH1', { agentId: 'A1', atMessageId: 'E1' });
    expect(threads.patchThread).toHaveBeenCalledWith('TH1', {
      archived: true,
      expected_version: 1,
    });
    expect(ctx.navigation.openAgentChat).toHaveBeenCalledWith(FORK_LINK);
  });

  it('marks the chat as leaving while /rewind applies, and ends the mark when it fails', async () => {
    const { ctx, threads } = withPage(PAGE);
    const end = jest.fn();
    ctx.beginLeaving.mockReturnValue(end);
    threads.forkThread.mockRejectedValueOnce(new ApiError(404, 'not_found'));
    await run(forkCommands, 'rewind', ctx);
    lastCard(ctx).items?.[0]?.run?.();
    press(lastCard(ctx), 'Rewind');
    expect(ctx.beginLeaving).toHaveBeenCalledWith('rewind');
    expect(end).not.toHaveBeenCalled();
    await settle();
    expect(end).toHaveBeenCalledTimes(1);
  });

  it('refuses while files are attached, when run and when confirmed', async () => {
    const { ctx, threads } = withPage(PAGE);
    ctx.attachedFiles.mockReturnValue(1);
    await run(forkCommands, 'rewind', ctx);
    expect(lastCard(ctx).title).toBe(FILES_ATTACHED_TITLE);
    ctx.attachedFiles.mockReturnValue(0);
    await run(forkCommands, 'rewind', ctx);
    lastCard(ctx).items?.[0]?.run?.();
    ctx.attachedFiles.mockReturnValue(1);
    press(lastCard(ctx), 'Rewind');
    await settle();
    expect(threads.forkThread).not.toHaveBeenCalled();
    expect(lastCard(ctx).title).toBe(FILES_ATTACHED_TITLE);
  });

  it('offers the new chat when this one could not be archived', async () => {
    const { ctx, threads } = withPage(PAGE);
    threads.patchThread.mockRejectedValue(new ApiError(500, 'unknown'));
    await run(forkCommands, 'rewind', ctx);
    lastCard(ctx).items?.[0]?.run?.();
    press(lastCard(ctx), 'Rewind');
    await settle();
    expect(ctx.navigation.openAgentChat).not.toHaveBeenCalled();
    press(lastCard(ctx), 'Open the new chat');
    expect(ctx.navigation.openAgentChat).toHaveBeenCalledWith(FORK_LINK);
  });
});

/** The user switched to another chat while the command ran. */
function away(ctx: { isOpen: jest.Mock }): void {
  ctx.isOpen.mockReturnValue(false);
}

function named(threads: ReturnType<typeof withPage>['threads']): void {
  threads.getThreadState.mockImplementation((id: string) =>
    Promise.resolve(threadState(1, { thread_id: id, title: id === 'FORK' ? 'Plan B' : 'Plan' })),
  );
}

describe('when the user switched away', () => {
  afterEach(() => {
    resetAway();
    markOpenChat('');
    setChatCovered(false);
  });

  it('/fork does not move them and leaves a notice naming the new chat', async () => {
    const { ctx, threads } = withPage(PAGE);
    named(threads);
    away(ctx);
    await run(forkCommands, 'fork', ctx);
    await settle();
    expect(ctx.navigation.openAgentChat).not.toHaveBeenCalled();
    expect(getAway().notices).toMatchObject([
      { kind: 'fork', failed: false, title: 'Plan B', source: 'Plan', link: FORK_LINK },
    ]);
  });

  it('/rewind confirmed while away leaves a rewind notice', async () => {
    const { ctx, threads } = withPage(PAGE);
    named(threads);
    await run(forkCommands, 'rewind', ctx);
    lastCard(ctx).items?.[2]?.run?.();
    away(ctx);
    press(lastCard(ctx), 'Rewind');
    await settle();
    await settle();
    expect(ctx.navigation.openAgentChat).not.toHaveBeenCalled();
    expect(getAway().notices).toMatchObject([{ kind: 'rewind', title: 'Plan B', link: FORK_LINK }]);
  });

  it('/rewind whose archive failed while away says the original is still active', async () => {
    const { ctx, threads } = withPage(PAGE);
    named(threads);
    threads.patchThread.mockRejectedValue(new ApiError(500, 'unknown'));
    await run(forkCommands, 'rewind', ctx);
    lastCard(ctx).items?.[2]?.run?.();
    away(ctx);
    press(lastCard(ctx), 'Rewind');
    await settle();
    await settle();
    expect(getAway().notices).toMatchObject([
      { kind: 'fork', title: 'Plan B', link: FORK_LINK, partial: true },
    ]);
  });

  it('a failed /fork leaves a failure notice that opens the source chat', async () => {
    const { ctx, threads } = withPage(PAGE);
    named(threads);
    threads.forkThread.mockRejectedValue(new ApiError(404, 'not_found'));
    away(ctx);
    await run(forkCommands, 'fork', ctx);
    await settle();
    expect(getAway().notices).toMatchObject([
      { kind: 'fork', failed: true, title: 'Plan', link: { threadId: 'TH1' } },
    ]);
  });

  it('a chat with no readable title is named New chat, not an empty pair of quotes', async () => {
    const { ctx, threads } = withPage(PAGE);
    threads.getThreadState.mockRejectedValue(new Error('offline'));
    away(ctx);
    await run(forkCommands, 'fork', ctx);
    await settle();
    expect(getAway().notices).toMatchObject([{ title: '', source: '' }]);
  });

  it('a page over the chat counts as away', async () => {
    const { ctx, threads } = withPage(PAGE);
    named(threads);
    setChatCovered(true);
    await run(forkCommands, 'fork', ctx);
    await settle();
    expect(ctx.navigation.openAgentChat).not.toHaveBeenCalled();
    expect(getAway().notices).toHaveLength(1);
  });

  it('shows nothing when the user is still in the source chat: the new chat opens', async () => {
    const { ctx } = withPage(PAGE);
    await run(forkCommands, 'fork', ctx);
    await settle();
    expect(ctx.navigation.openAgentChat).toHaveBeenCalledWith(FORK_LINK);
    expect(getAway().notices).toHaveLength(0);
  });

  it('shows nothing when the user is already in the new chat', async () => {
    const { ctx, threads } = withPage(PAGE);
    named(threads);
    markOpenChat('FORK');
    away(ctx);
    await run(forkCommands, 'fork', ctx);
    await settle();
    expect(getAway().notices).toHaveLength(0);
  });
});
