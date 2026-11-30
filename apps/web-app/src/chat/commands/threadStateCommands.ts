import type { AgentThread } from '@magnet/api-contract';
import { formatRelative } from '../relativeTime';
import {
  attemptThread,
  chatCommand,
  confirmThread,
  oneLine,
  openChat,
  refuseWithFiles,
  saveThread,
  threadsOf,
  type ThreadChange,
} from './threadCommandSupport';
import type {
  ChatCommandContext,
  CommandArgs,
  CommandContext,
  NoticeItem,
  SlashCommand,
} from './types';

/** Longest thread title and goal (mirror the contract's limits). */
export const TITLE_MAX = 120;
export const GOAL_MAX = 2000;
/** How many recent chats /resume lists. */
export const RESUME_LIMIT = 20;
/** Name of a chat that has no title and no first message. */
export const UNTITLED_CHAT = 'Untitled chat';
/** The /goal argument that removes the goal. */
const CLEAR_GOAL = 'clear';

/** Saves a change and hands the UI the saved state. */
async function save(ctx: CommandContext, change: ThreadChange) {
  const threads = threadsOf(ctx);
  if (!threads) return undefined;
  const state = await saveThread(threads, ctx.threadId, change);
  ctx.onThreadState?.(state);
  return state;
}

async function rename(ctx: ChatCommandContext, args: CommandArgs): Promise<void> {
  // `raw`, not `text`: a title may start with '@'. A title is one line.
  const title = oneLine(args.raw);
  if (title === '') return ctx.notify({ title: 'Usage: /rename <title>', tone: 'error' });
  if (title.length > TITLE_MAX) {
    const limit = String(TITLE_MAX);
    return ctx.notify({ title: `A title can be at most ${limit} characters`, tone: 'error' });
  }
  await attemptThread(ctx, "Couldn't rename this chat", async () => {
    if (await save(ctx, { title })) ctx.notify({ title: `Chat renamed to ${title}` });
  });
}

function archive(ctx: ChatCommandContext): void {
  if (!threadsOf(ctx) || refuseWithFiles(ctx)) return;
  confirmThread(ctx, {
    title: 'Archive this chat?',
    body: 'It leaves your chat list and takes no new messages. A new chat starts.',
    label: 'Archive chat',
    failTitle: "Couldn't archive this chat",
    apply: async () => {
      if (await save(ctx, { archived: true })) ctx.navigation.newChat();
    },
    leaves: 'archive',
  });
}

async function showGoal(ctx: CommandContext): Promise<void> {
  const threads = threadsOf(ctx);
  if (!threads) return;
  const state = await threads.getThreadState(ctx.threadId);
  ctx.onThreadState?.(state);
  if (state.goal === null) {
    return ctx.notify({ title: 'No goal set', body: 'Set one with /goal <text>.' });
  }
  ctx.notify({ title: 'Goal', body: state.goal });
}

async function goal(ctx: CommandContext, args: CommandArgs): Promise<void> {
  const text = args.raw.trim();
  if (text === '') {
    await attemptThread(ctx, "Couldn't read the goal", () => showGoal(ctx));
    return;
  }
  if (text.toLowerCase() === CLEAR_GOAL) {
    await attemptThread(ctx, "Couldn't clear the goal", async () => {
      if (await save(ctx, { goal: null })) ctx.notify({ title: 'Goal cleared' });
    });
    return;
  }
  if (text.length > GOAL_MAX) {
    const limit = String(GOAL_MAX);
    return ctx.notify({ title: `A goal can be at most ${limit} characters`, tone: 'error' });
  }
  await attemptThread(ctx, "Couldn't set the goal", async () => {
    if (await save(ctx, { goal: text })) ctx.notify({ title: 'Goal set', body: text });
  });
}

/** The line under a chat in the /resume list: its newest message and when it was active. */
function resumeDetail(thread: AgentThread, now: number): string {
  const when = formatRelative(thread.last_activity_at, now);
  return [thread.preview, when].filter((part) => !!part).join(' · ');
}

function resumeItem(ctx: ChatCommandContext, thread: AgentThread, now: number): NoticeItem {
  const link = { agentId: ctx.agent.id, threadId: thread.thread_id, messageId: '' };
  const label = thread.title || UNTITLED_CHAT;
  return {
    label,
    detail: resumeDetail(thread, now),
    run: () => openChat(ctx, link),
  };
}

async function resume(ctx: ChatCommandContext): Promise<void> {
  if (refuseWithFiles(ctx)) return;
  await attemptThread(ctx, "Couldn't list your chats", async () => {
    const list = await ctx.api.listAgentThreads(ctx.agent.id, { limit: RESUME_LIMIT });
    const others = list.threads.filter((thread) => thread.thread_id !== ctx.threadId);
    if (others.length === 0) return ctx.notify({ title: 'There is no other chat to resume' });
    const now = Date.now();
    const items = others.map((thread) => resumeItem(ctx, thread, now));
    ctx.notify({ title: 'Resume a chat', body: 'Pick a chat to open.', items });
  });
}

/** /rename, /archive and /resume of a 1:1 chat, and /goal of any thread. */
export const threadStateCommands: readonly SlashCommand[] = [
  chatCommand({ name: 'resume', description: 'Reopen one of your recent chats' }, resume),
  chatCommand(
    { name: 'rename', argsHint: '<title>', freeText: true, description: 'Rename this chat' },
    rename,
  ),
  chatCommand({ name: 'archive', description: 'Archive this chat and start a new one' }, archive),
  {
    name: 'goal',
    surfaces: ['room', 'chat'],
    argsHint: '[text|clear]',
    freeText: true,
    description: 'Show, set or clear the goal of this thread',
    run: goal,
  },
];
