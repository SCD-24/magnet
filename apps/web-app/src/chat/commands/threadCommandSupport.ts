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

/** Body of a failure notice that has nothing more specific to say. */
export const TRY_AGAIN_TEXT = 'Try again.';
/** Shown when the pane has no thread client (a partial API). */
export const NO_THREADS_TEXT = 'This is not available here.';
/** Refusal to open another chat while files wait in the composer. */
export const FILES_ATTACHED_TITLE = 'Send or remove the attached files first';
export const FILES_ATTACHED_BODY =
  'This opens another chat, and the files attached here would not go with you.';

/** The thread state change a command asks for; the version is read first. */
export type ThreadChange = Omit<PatchThread, 'expected_version'>;

/**
 * The thread client, or a notice saying it is missing.
 * @param ctx - the command context.
 * @returns the client, if any.
 */
export function threadsOf(ctx: CommandContext): ThreadsApi | undefined {
  const threads = ctx.api.threads;
  if (!threads) ctx.notify({ title: NO_THREADS_TEXT, tone: 'error' });
  return threads;
}

/**
 * Saves a change to the thread's state: reads its version, then patches; a version conflict
 * (another tab saved first) is retried once at the version the conflict returned.
 * @param threads - the thread client.
 * @param threadId - the thread.
 * @param change - the fields to change.
 * @returns the saved state.
 */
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

/**
 * The notice of an archived chat, with the New chat action.
 * @param ctx - the command context.
 * @returns the card.
 */
export function archivedNotice(ctx: CommandContext): NoticeCard {
  const actions = [{ label: 'New chat', run: ctx.navigation.newChat }];
  return { title: ARCHIVED_CHAT_TEXT, actions, tone: 'error' };
}

/**
 * Reports a failed call: an archived chat says so and offers New chat; others name the failure.
 * @param ctx - the command context.
 * @param title - the notice title.
 * @param error - the thrown value.
 */
export function reportFailure(ctx: CommandContext, title: string, error: unknown): void {
  if (isThreadArchived(error)) return ctx.notify(archivedNotice(ctx));
  ctx.notify({ title, body: failureText(error, TRY_AGAIN_TEXT), tone: 'error' });
}

/**
 * Runs a command's calls and turns a failure into a notice.
 * @param ctx - the command context.
 * @param failTitle - the notice title when it fails.
 * @param work - the calls and the success notice.
 * @returns true when the work succeeded.
 */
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

/**
 * Runs a command's work that opens another chat: the composer takes no files until it settles.
 * @param ctx - the command context.
 * @param command - the command's name, without the '/'.
 * @param work - the work, which may open the new chat.
 * @returns what the work returns.
 */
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

/**
 * Refuses to open another chat while the composer holds files: leaving remounts it without them.
 * @param ctx - the command context.
 * @returns true when it refused (and said why).
 */
export function refuseWithFiles(ctx: CommandContext): boolean {
  if (ctx.attachedFiles() === 0) return false;
  ctx.notify({ title: FILES_ATTACHED_TITLE, body: FILES_ATTACHED_BODY, tone: 'error' });
  return true;
}

/**
 * Opens another chat, unless files are attached here.
 * @param ctx - the command context.
 * @param link - the chat to open.
 */
export function openChat(ctx: CommandContext, link: AgentChatLink): void {
  if (!refuseWithFiles(ctx)) ctx.navigation.openAgentChat(link);
}

/** A change waiting for the user's confirmation. */
export interface ThreadConfirmation {
  title: string;
  body: string;
  label: string;
  failTitle: string;
  apply: () => Promise<void>;
  /**
   * Set when the change opens another chat (this is the command's name): it is refused while
   * files are attached, and the composer takes no files while it runs.
   */
  leaves?: string;
}

/**
 * Shows a card whose button applies the change once; a failed change can be pressed again.
 * @param ctx - the command context.
 * @param confirmation - the card's copy and the change.
 */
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

/** What a 1:1 chat command does once it is known to run in a 1:1 chat. */
type ChatRun = (ctx: ChatCommandContext, args: CommandArgs) => void | Promise<void>;

/**
 * A command offered in 1:1 chats only.
 * @param definition - name, hint and description.
 * @param run - what it does.
 * @returns the command.
 */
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

/**
 * One line of free text: line breaks become spaces, ends trimmed.
 * @param text - the typed text.
 * @returns the line.
 */
export function oneLine(text: string): string {
  return text.replace(/\s*[\r\n]+\s*/g, ' ').trim();
}
