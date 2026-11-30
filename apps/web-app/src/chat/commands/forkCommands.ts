import type { ApiEvent, ThreadItem } from '../../api';
import type { AgentChatLink } from '../AgentMessageCard';
import { publishAway, watching, type AwayKind } from '../awayNotice';
import { formatHandle } from '../handle';
import type { ThreadsApi } from '../threadsApi';
import { timeOf } from '../turnTime';
import { TYPE_MESSAGE_RECEIVED } from '../userTurns';
import {
  attemptThread,
  chatCommand,
  confirmThread,
  openChat,
  refuseWithFiles,
  reportFailure,
  saveThread,
  threadsOf,
  whileLeaving,
} from './threadCommandSupport';
import type { ChatCommandContext, CommandArgs, NoticeItem, SlashCommand } from './types';

const TYPE_AGENT_REPLY = 'agent.reply';
/** How many recent messages /rewind offers. */
export const REWIND_CHOICES = 10;
/** Longest excerpt of a message in the /rewind list. */
const EXCERPT_MAX = 80;

/** Said before a rewind: forking the chat does not reach outside it. */
export const NOT_UNDONE_TEXT = 'Files and actions on the computer are not undone.';
export const NO_FORK_POINT_TEXT = 'There is no message in this chat to fork from yet.';
export const KEEPS_REPLY_TEXT = 'The new chat keeps everything up to and including this reply.';
export const KEEPS_MESSAGE_TEXT =
  'The new chat keeps everything up to this message, and its reply if it has one.';

/** A message of the thread a fork can be made at: a user message or an agent reply. */
interface ForkPoint {
  id: string;
  mine: boolean;
  text: string;
  agentId: string;
  at?: string;
}

function str(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  return typeof value === 'string' ? value : '';
}

function forkPoint(item: ThreadItem, threadId: string): ForkPoint[] {
  if (!('payload' in item)) return [];
  const event: ApiEvent = item;
  const kind = event.type === TYPE_MESSAGE_RECEIVED || event.type === TYPE_AGENT_REPLY;
  const own = str(event.payload, 'threadId') === threadId && event.payload['side'] !== true;
  if (!kind || !own) return [];
  const mine = event.type === TYPE_MESSAGE_RECEIVED;
  const text = str(event.payload, 'text');
  return [
    { id: event.id, mine, text, agentId: str(event.payload, 'agentId'), at: event.occurred_at },
  ];
}

/** The thread's messages a fork can be made at, newest first, from its latest history page. */
async function forkPoints(ctx: ChatCommandContext): Promise<ForkPoint[]> {
  const page = await ctx.api.getLatestThreadEvents(ctx.threadId);
  const points = page.events.flatMap((item) => forkPoint(item, ctx.threadId));
  return points.sort((a, b) => (a.id < b.id ? 1 : -1));
}

/** A chat's title, or '' when it has none or cannot be read: a notice must not wait on it. */
async function titleOf(threads: ThreadsApi, threadId: string): Promise<string> {
  try {
    return (await threads.getThreadState(threadId)).title ?? '';
  } catch {
    return '';
  }
}

/** Tells a user who is in another chat that the new chat exists (or that the command failed). */
async function tellAway(
  ctx: ChatCommandContext,
  threads: ThreadsApi,
  outcome: { kind: AwayKind; failed: boolean; link: AgentChatLink; partial?: boolean },
): Promise<void> {
  const { link, failed } = outcome;
  const [source, fresh] = await Promise.all([
    titleOf(threads, ctx.threadId),
    failed ? Promise.resolve('') : titleOf(threads, link.threadId),
  ]);
  publishAway({ ...outcome, source, title: failed ? source : fresh });
}

/** Opens the new chat, or, when the user has gone to another chat, says it is ready. */
function arrive(
  ctx: ChatCommandContext,
  threads: ThreadsApi,
  kind: AwayKind,
  link: AgentChatLink,
  partial = false,
) {
  if (watching(ctx.isOpen)) return ctx.navigation.openAgentChat(link);
  void tellAway(ctx, threads, { kind, failed: false, link, partial });
}

/** Runs the work; a failure while the user is in another chat is also told there. */
async function reportingAway(
  ctx: ChatCommandContext,
  threads: ThreadsApi,
  kind: AwayKind,
  work: () => Promise<void>,
): Promise<void> {
  try {
    await work();
  } catch (error) {
    if (!watching(ctx.isOpen)) {
      const link = { agentId: ctx.agent.id, threadId: ctx.threadId, messageId: '' };
      void tellAway(ctx, threads, { kind, failed: true, link });
    }
    throw error;
  }
}

/** Forks at the message and opens the new chat. */
async function forkAndOpen(ctx: ChatCommandContext, threads: ThreadsApi, at: string) {
  const agentId = ctx.agent.id;
  const { threadId } = await threads.forkThread(ctx.threadId, { agentId, atMessageId: at });
  return { agentId, threadId, messageId: '' };
}

async function fork(ctx: ChatCommandContext, args: CommandArgs): Promise<void> {
  const threads = threadsOf(ctx);
  if (!threads || refuseWithFiles(ctx)) return;
  await whileLeaving(ctx, 'fork', () =>
    attemptThread(ctx, "Couldn't fork this chat", () =>
      reportingAway(ctx, threads, 'fork', async () => {
        const at = args.text || (await forkPoints(ctx))[0]?.id;
        if (at === undefined) return ctx.notify({ title: NO_FORK_POINT_TEXT });
        arrive(ctx, threads, 'fork', await forkAndOpen(ctx, threads, at));
      }),
    ),
  );
}

/** Forks, archives this chat and opens the fork; a failed archive still offers the fork. */
async function rewindTo(ctx: ChatCommandContext, threads: ThreadsApi, point: ForkPoint) {
  const link = await forkAndOpen(ctx, threads, point.id);
  try {
    ctx.onThreadState?.(await saveThread(threads, ctx.threadId, { archived: true }));
  } catch (error) {
    reportFailure(ctx, "The new chat is ready, but this chat couldn't be archived", error);
    if (!watching(ctx.isOpen)) return arrive(ctx, threads, 'fork', link, true);
    const open = { label: 'Open the new chat', run: () => openChat(ctx, link) };
    return ctx.notify({ title: 'Open the new chat?', actions: [open] });
  }
  arrive(ctx, threads, 'rewind', link);
}

function confirmRewind(ctx: ChatCommandContext, threads: ThreadsApi, point: ForkPoint): void {
  const keeps = point.mine ? KEEPS_MESSAGE_TEXT : KEEPS_REPLY_TEXT;
  confirmThread(ctx, {
    title: 'Rewind to this message?',
    body: `${keeps} This chat is archived and the new one opens.\n${NOT_UNDONE_TEXT}`,
    label: 'Rewind',
    failTitle: "Couldn't rewind this chat",
    apply: () => reportingAway(ctx, threads, 'rewind', () => rewindTo(ctx, threads, point)),
    leaves: 'rewind',
  });
}

function excerpt(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > EXCERPT_MAX ? `${line.slice(0, EXCERPT_MAX - 1)}…` : line;
}

function rewindItem(ctx: ChatCommandContext, threads: ThreadsApi, point: ForkPoint): NoticeItem {
  const who = point.mine ? 'You' : formatHandle(ctx.agent.handle);
  const time = timeOf(point.at)?.label;
  const detail = time ? `${who}, ${time}` : who;
  return {
    label: excerpt(point.text) || '(files only)',
    detail,
    run: () => confirmRewind(ctx, threads, point),
  };
}

async function rewind(ctx: ChatCommandContext): Promise<void> {
  const threads = threadsOf(ctx);
  if (!threads || refuseWithFiles(ctx)) return;
  await attemptThread(ctx, "Couldn't list this chat's messages", async () => {
    const points = (await forkPoints(ctx)).slice(0, REWIND_CHOICES);
    if (points.length === 0) return ctx.notify({ title: NO_FORK_POINT_TEXT });
    const items = points.map((point) => rewindItem(ctx, threads, point));
    ctx.notify({
      title: 'Rewind to which message?',
      body: 'Pick the last message to keep.',
      items,
    });
  });
}

/** /fork and /rewind of a 1:1 chat. */
export const forkCommands: readonly SlashCommand[] = [
  chatCommand(
    { name: 'fork', description: 'Continue in a new chat that keeps the messages so far' },
    fork,
  ),
  chatCommand(
    { name: 'rewind', description: 'Go back to an earlier message in a new chat' },
    rewind,
  ),
];
