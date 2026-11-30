import { ApiError } from '../../api';
import { ThreadStateConflictError } from '../threadsApi';
import { lastCard, run } from './commandContext-harness';
import { threadCommands } from './threadCommands';
import {
  ARCHIVED_ERROR,
  chatWithThreads,
  roomWithThreads,
  threadState,
} from './threadCommands-harness';
import { FILES_ATTACHED_TITLE } from './threadCommandSupport';
import { BTW_USAGE_ROOM, COMPACTING_NOTICE, NO_MODEL_CALL_TEXT } from './threadInfoCommands';
import { GOAL_MAX, RESUME_LIMIT, TITLE_MAX, UNTITLED_CHAT } from './threadStateCommands';
import type { NoticeCard } from './types';

function press(card: NoticeCard, label: string): void {
  const action = card.actions?.find((candidate) => candidate.label === label);
  if (!action) throw new Error(`no action ${label}`);
  action.run();
}

describe('/compact', () => {
  it("asks for the 1:1 thread's compaction and says it is compacting, not done", async () => {
    const { ctx, threads } = chatWithThreads();
    await run(threadCommands, 'compact', ctx);
    expect(threads.compactThread).toHaveBeenCalledWith('TH1', undefined);
    expect(lastCard(ctx)).toEqual(COMPACTING_NOTICE);
    expect(COMPACTING_NOTICE.body).toMatch(/nothing new to summarise/);
  });

  it('names the room member asked, or none so the lead does it', async () => {
    const { ctx, threads } = roomWithThreads();
    await run(threadCommands, 'compact', ctx, { handle: 'OPS' });
    expect(threads.compactThread).toHaveBeenLastCalledWith('TH1', 'A2');
    await run(threadCommands, 'compact', ctx);
    expect(threads.compactThread).toHaveBeenLastCalledWith('TH1', undefined);
  });

  it('refuses a handle that is not a member', async () => {
    const { ctx, threads } = roomWithThreads();
    await run(threadCommands, 'compact', ctx, { handle: 'ghost' });
    expect(threads.compactThread).not.toHaveBeenCalled();
    expect(lastCard(ctx)).toMatchObject({ title: '@ghost is not in this room', tone: 'error' });
  });
});

describe('/context', () => {
  it('shows the share in use with a gauge, the model and an estimated window', async () => {
    const { ctx, threads } = chatWithThreads();
    const usage = { inputTokens: 50000, contextWindow: 200000, model: 'm-1', at: null };
    threads.getThreadContext.mockResolvedValue({ ...usage, estimated: true });
    await run(threadCommands, 'context', ctx);
    const card = lastCard(ctx);
    expect(card).toMatchObject({ title: 'Context: 25% used', body: 'Model: m-1' });
    expect(card.meter).toMatchObject({ value: 50000, max: 200000 });
    expect(card.meter?.text).toBe(
      `${(50000).toLocaleString()} of ${(200000).toLocaleString()} (estimated) tokens`,
    );
  });

  it('says there is nothing to measure before the newest task called the model', async () => {
    const { ctx, threads } = roomWithThreads();
    const none = { inputTokens: 0, contextWindow: 200000, model: null, at: null };
    threads.getThreadContext.mockResolvedValue({ ...none, estimated: true });
    await run(threadCommands, 'context', ctx);
    expect(lastCard(ctx)).toEqual({ title: 'Context', body: NO_MODEL_CALL_TEXT });
  });
});

describe('/btw', () => {
  it("posts the 1:1 question as typed to the chat's agent", async () => {
    const { ctx } = chatWithThreads();
    await run(threadCommands, 'btw', ctx, { handle: 'x', text: 'y', raw: '@x y' });
    expect(ctx.sendSide).toHaveBeenCalledWith('@x y', undefined);
    expect(ctx.notify).not.toHaveBeenCalled();
  });

  it('asks the named room member, or the only one, and needs a name otherwise', async () => {
    const { ctx } = roomWithThreads();
    await run(threadCommands, 'btw', ctx, { handle: 'dev', text: 'why?', raw: '@dev why?' });
    expect(ctx.sendSide).toHaveBeenLastCalledWith('@dev why?', 'A1');
    await run(threadCommands, 'btw', ctx, { text: 'why?', raw: 'why?' });
    expect(lastCard(ctx)).toMatchObject({ title: BTW_USAGE_ROOM, tone: 'error' });
    const single = { ...ctx, members: [ctx.members[1]] };
    await run(threadCommands, 'btw', single, { text: 'why?', raw: 'why?' });
    expect(ctx.sendSide).toHaveBeenLastCalledWith('why?', 'A2');
    expect(ctx.sendSide).toHaveBeenCalledTimes(2);
  });

  it('needs a question', async () => {
    const { ctx } = roomWithThreads();
    await run(threadCommands, 'btw', ctx, { handle: 'dev', raw: '@dev' });
    expect(ctx.sendSide).not.toHaveBeenCalled();
  });

  it('offers New chat when the chat is archived', async () => {
    const { ctx } = chatWithThreads();
    ctx.sendSide.mockRejectedValue(ARCHIVED_ERROR);
    await run(threadCommands, 'btw', ctx, { text: 'q', raw: 'q' });
    const card = lastCard(ctx);
    expect(card).toMatchObject({ title: 'This chat is archived', tone: 'error' });
    press(card, 'New chat');
    expect(ctx.navigation.newChat).toHaveBeenCalled();
  });
});

describe('/resume', () => {
  it('lists the other chats with title, preview and last activity, and opens the one picked', async () => {
    const { ctx } = chatWithThreads();
    const at = new Date(Date.now() - 5 * 60000).toISOString();
    const thread = (id: string, title?: string) => ({
      ...{ thread_id: id, last_event_id: 'E', last_activity_at: at, preview: 'last words' },
      ...(title ? { title } : {}),
    });
    const threads = [thread('TH1', 'This one'), thread('T2', 'Plan'), thread('T3')];
    ctx.api.listAgentThreads.mockResolvedValue({ threads });
    await run(threadCommands, 'resume', ctx);
    expect(ctx.api.listAgentThreads).toHaveBeenCalledWith('A1', { limit: RESUME_LIMIT });
    const items = lastCard(ctx).items ?? [];
    expect(items.map((item) => item.label)).toEqual(['Plan', UNTITLED_CHAT]);
    expect(items[0]?.detail).toMatch(/^last words · 5 minutes ago$/);
    items[0]?.run?.();
    const link = { agentId: 'A1', threadId: 'T2', messageId: '' };
    expect(ctx.navigation.openAgentChat).toHaveBeenCalledWith(link);
  });

  it('refuses to open another chat while files are attached, when run and when picked', async () => {
    const { ctx } = chatWithThreads();
    ctx.attachedFiles.mockReturnValue(1);
    await run(threadCommands, 'resume', ctx);
    expect(ctx.api.listAgentThreads).not.toHaveBeenCalled();
    expect(lastCard(ctx).title).toBe(FILES_ATTACHED_TITLE);
    ctx.attachedFiles.mockReturnValue(0);
    const at = new Date().toISOString();
    const threads = [{ thread_id: 'T2', last_event_id: 'E', last_activity_at: at }];
    ctx.api.listAgentThreads.mockResolvedValue({ threads });
    await run(threadCommands, 'resume', ctx);
    ctx.attachedFiles.mockReturnValue(2);
    lastCard(ctx).items?.[0]?.run?.();
    expect(ctx.navigation.openAgentChat).not.toHaveBeenCalled();
    expect(lastCard(ctx).title).toBe(FILES_ATTACHED_TITLE);
  });

  it('says when there is no other chat', async () => {
    const { ctx } = chatWithThreads();
    await run(threadCommands, 'resume', ctx);
    expect(lastCard(ctx).title).toBe('There is no other chat to resume');
  });

  it('is the room /resume on the other surface', () => {
    const surfaces = threadCommands.filter((c) => c.name === 'resume').map((c) => c.surfaces);
    expect(surfaces).toEqual([['chat']]);
  });
});

describe('/rename', () => {
  it('saves one line at the version read, and retries once after a conflict', async () => {
    const { ctx, threads } = chatWithThreads();
    threads.patchThread.mockRejectedValueOnce(new ThreadStateConflictError(threadState(7)));
    await run(threadCommands, 'rename', ctx, { raw: 'New\nname' });
    expect(threads.patchThread.mock.calls).toEqual([
      ['TH1', { title: 'New name', expected_version: 1 }],
      ['TH1', { title: 'New name', expected_version: 7 }],
    ]);
    expect(ctx.onThreadState).toHaveBeenCalledWith(threadState(2, { title: 'New name' }));
    expect(lastCard(ctx).title).toBe('Chat renamed to New name');
  });

  it('refuses an empty or too long title', async () => {
    const { ctx, threads } = chatWithThreads();
    await run(threadCommands, 'rename', ctx, { raw: ' ' });
    expect(lastCard(ctx).title).toBe('Usage: /rename <title>');
    await run(threadCommands, 'rename', ctx, { raw: 'x'.repeat(TITLE_MAX + 1) });
    expect(lastCard(ctx).tone).toBe('error');
    expect(threads.patchThread).not.toHaveBeenCalled();
  });

  it('reports a failed save', async () => {
    const { ctx, threads } = chatWithThreads();
    threads.patchThread.mockRejectedValue(new ApiError(404, 'not_found'));
    await run(threadCommands, 'rename', ctx, { raw: 'X' });
    expect(lastCard(ctx)).toMatchObject({ title: "Couldn't rename this chat", tone: 'error' });
  });
});

describe('/archive', () => {
  it('archives only once confirmed, then starts a new chat', async () => {
    const { ctx, threads } = chatWithThreads();
    await run(threadCommands, 'archive', ctx);
    expect(threads.patchThread).not.toHaveBeenCalled();
    press(lastCard(ctx), 'Archive chat');
    await new Promise(process.nextTick);
    expect(threads.patchThread).toHaveBeenCalledWith('TH1', {
      archived: true,
      expected_version: 1,
    });
    expect(ctx.navigation.newChat).toHaveBeenCalled();
  });

  it('marks the chat as leaving until archiving settles, also when it fails', async () => {
    const { ctx, threads } = chatWithThreads();
    const end = jest.fn();
    ctx.beginLeaving.mockReturnValue(end);
    threads.patchThread.mockRejectedValue(new ApiError(404, 'not_found'));
    await run(threadCommands, 'archive', ctx);
    expect(ctx.beginLeaving).not.toHaveBeenCalled();
    press(lastCard(ctx), 'Archive chat');
    expect(ctx.beginLeaving).toHaveBeenCalledWith('archive');
    expect(end).not.toHaveBeenCalled();
    await new Promise(process.nextTick);
    expect(end).toHaveBeenCalledTimes(1);
  });

  it('refuses while files are attached, when run and when confirmed', async () => {
    const { ctx, threads } = chatWithThreads();
    ctx.attachedFiles.mockReturnValue(1);
    await run(threadCommands, 'archive', ctx);
    expect(lastCard(ctx).title).toBe(FILES_ATTACHED_TITLE);
    ctx.attachedFiles.mockReturnValue(0);
    await run(threadCommands, 'archive', ctx);
    const card = lastCard(ctx);
    ctx.attachedFiles.mockReturnValue(1);
    press(card, 'Archive chat');
    await new Promise(process.nextTick);
    expect(threads.patchThread).not.toHaveBeenCalled();
    expect(lastCard(ctx).title).toBe(FILES_ATTACHED_TITLE);
    ctx.attachedFiles.mockReturnValue(0);
    press(card, 'Archive chat');
    await new Promise(process.nextTick);
    expect(ctx.navigation.newChat).toHaveBeenCalled();
  });
});

describe('/goal', () => {
  it('shows the goal, or that there is none', async () => {
    const { ctx, threads } = roomWithThreads();
    await run(threadCommands, 'goal', ctx);
    expect(lastCard(ctx).title).toBe('No goal set');
    threads.getThreadState.mockResolvedValue(threadState(3, { goal: 'Ship it' }));
    await run(threadCommands, 'goal', ctx);
    expect(lastCard(ctx)).toEqual({ title: 'Goal', body: 'Ship it' });
    expect(ctx.onThreadState).toHaveBeenLastCalledWith(threadState(3, { goal: 'Ship it' }));
  });

  it('sets and clears the goal of a room', async () => {
    const { ctx, threads } = roomWithThreads();
    await run(threadCommands, 'goal', ctx, { raw: 'Ship it' });
    expect(threads.patchThread).toHaveBeenLastCalledWith('TH1', {
      goal: 'Ship it',
      expected_version: 1,
    });
    await run(threadCommands, 'goal', ctx, { raw: 'Clear' });
    expect(threads.patchThread).toHaveBeenLastCalledWith('TH1', {
      goal: null,
      expected_version: 1,
    });
    expect(lastCard(ctx).title).toBe('Goal cleared');
  });

  it('refuses a goal over the limit', async () => {
    const { ctx, threads } = chatWithThreads();
    await run(threadCommands, 'goal', ctx, { raw: 'x'.repeat(GOAL_MAX + 1) });
    expect(threads.patchThread).not.toHaveBeenCalled();
    expect(lastCard(ctx).tone).toBe('error');
  });
});
