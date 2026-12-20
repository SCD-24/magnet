import type { PatchThread, ThreadState } from '@magnet/api-contract';
import type { AgentChatLink } from '../AgentMessageCard';
import { ARCHIVED_CHAT_TEXT, isThreadArchived } from '../sendFailure';
import { ThreadStateConflictError, type ThreadsApi } from '../threadsApi';
import { failureText } from './failureText';
import type {
  ChatCommandContext,
  CommandArgs,
  CommandContext,
  NoticeCard,
  SlashCommand,
} from './types';

export const TRY_AGAIN_TEXT = 'Try again.';
export const NO_THREADS_TEXT = 'This is not available here.';
export const FILES_ATTACHED_TITLE = 'Send or remove the attached files first';
export const FILES_ATTACHED_BODY =
  'This opens another chat, and the files attached here would not go with you.';

export type ThreadChange = Omit<PatchThread, 'expected_version'>;

export function threadsOf(ctx: CommandContext): ThreadsApi | undefined {
  const threads = ctx.api.threads;
  if (!threads) ctx.notify({ title: NO_THREADS_TEXT, tone: 'error' });
  return threads;
}

export async function saveThread(
  threads: ThreadsApi,
  threadId: string,
  change: ThreadChange,
): Promise<ThreadState> {
  const { version } = await threads.getThreadState(threadId);
  try {
    return await threads.patchThread(threadId, { ...change, expected_version: version });
  } catch (error) {
    if (!(error instanceof ThreadStateConflictError)) throw error;
    const retry = { ...change, expected_version: error.state.version };
    return threads.patchThread(threadId, retry);
  }
}

export function archivedNotice(ctx: CommandContext): NoticeCard {
  const actions = [{ label: 'New chat', run: ctx.navigation.newChat }];
  return { title: ARCHIVED_CHAT_TEXT, actions, tone: 'error' };
}

export function reportFailure(ctx: CommandContext, title: string, error: unknown): void {
  if (isThreadArchived(error)) return ctx.notify(archivedNotice(ctx));
  ctx.notify({ title, body: failureText(error, TRY_AGAIN_TEXT), tone: 'error' });
}

export async function attemptThread(
  ctx: CommandContext,
  failTitle: string,
  work: () => Promise<void>,
): Promise<boolean> {
  try {
    await work();
    return true;
  } catch (error) {
    reportFailure(ctx, failTitle, error);
    return false;
  }
}

export async function whileLeaving<T>(
  ctx: CommandContext,
  command: string,
  work: () => Promise<T>,
): Promise<T> {
  const end = ctx.beginLeaving(command);
  try {
    return await work();
  } finally {
    end();
  }
}

export function refuseWithFiles(ctx: CommandContext): boolean {
  if (ctx.attachedFiles() === 0) return false;
  ctx.notify({ title: FILES_ATTACHED_TITLE, body: FILES_ATTACHED_BODY, tone: 'error' });
  return true;
}

export function openChat(ctx: CommandContext, link: AgentChatLink): void {
  if (!refuseWithFiles(ctx)) ctx.navigation.openAgentChat(link);
}

export interface ThreadConfirmation {
  title: string;
  body: string;
  label: string;
  failTitle: string;
  apply: () => Promise<void>;
  leaves?: string;
}

export function confirmThread(ctx: CommandContext, confirmation: ThreadConfirmation): void {
  const { title, body, label, failTitle, apply, leaves } = confirmation;
  let sent = false;
  const run = (): void => {
    if (sent || (leaves !== undefined && refuseWithFiles(ctx))) return;
    sent = true;
    const work = leaves === undefined ? apply : () => whileLeaving(ctx, leaves, apply);
    void attemptThread(ctx, failTitle, work).then((done) => {
      sent = done;
    });
  };
  ctx.notify({ title, body, actions: [{ label, run }] });
}

type ChatRun = (ctx: ChatCommandContext, args: CommandArgs) => void | Promise<void>;

export function chatCommand(
  definition: Omit<SlashCommand, 'surfaces' | 'run'>,
  run: ChatRun,
): SlashCommand {
  return {
    ...definition,
    surfaces: ['chat'],
    run: (ctx, args) => {
      if (ctx.surface === 'chat') return run(ctx, args);
      ctx.notify({ title: `/${definition.name} works in 1:1 chats only`, tone: 'error' });
    },
  };
}

export function oneLine(text: string): string {
  return text.replace(/\s*[\r\n]+\s*/g, ' ').trim();
}
