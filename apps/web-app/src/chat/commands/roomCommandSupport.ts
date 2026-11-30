import type { Room } from '@magnet/api-contract';
import { ApiError, describeApiError, isUnauthorized, type Agent } from '../../api';
import { conflictRoom } from '../../roomsApi';
import { formatHandle } from '../handle';
import { ARCHIVE_CONFLICT_TEXT } from '../roomAnnouncement';
import { MEMBER_LIMIT_NOTICE } from '../useRoomMembership';
import type { CommandArgs, NoticeCard, RoomCommandContext, SlashCommand } from './types';

const HTTP_CONFLICT = 409;

/** Body of a failure notice that has nothing more specific to say. */
export const TRY_AGAIN_TEXT = 'Try again.';
/** Body of a failure whose confirmation card was taken away, so its button cannot be retried. */
export const RUN_AGAIN_TEXT = 'The room changed. Run the command again.';

/** What a room command does once it is known to run in a room. */
type RoomRun = (ctx: RoomCommandContext, args: CommandArgs) => void | Promise<void>;

/** A command offered in rooms only. */
export function roomCommand(
  definition: Omit<SlashCommand, 'surfaces' | 'run'>,
  run: RoomRun,
): SlashCommand {
  return {
    ...definition,
    surfaces: ['room'],
    run: (ctx, args) => {
      if (ctx.surface === 'room') return run(ctx, args);
      ctx.notify({ title: `/${definition.name} works in rooms only`, tone: 'error' });
    },
  };
}

function failureText(error: unknown, retry: string): string {
  if (!(error instanceof ApiError)) return retry;
  if (error.status === HTTP_CONFLICT && error.reason === 'member_limit') return MEMBER_LIMIT_NOTICE;
  if (isUnauthorized(error)) return describeApiError(error);
  return retry;
}

/** Reports a refused change; a version conflict hands the fresh room to the UI. */
function reportFailure(
  ctx: RoomCommandContext,
  title: string,
  error: unknown,
  retry = TRY_AGAIN_TEXT,
): void {
  const fresh = conflictRoom(error);
  if (fresh) ctx.onRoomChange(fresh);
  const body = fresh ? ARCHIVE_CONFLICT_TEXT : failureText(error, retry);
  ctx.notify({ title, body, tone: 'error' });
}

/**
 * Runs a room call and turns a failure into a notice.
 * @param ctx - the room context.
 * @param failTitle - the notice title when it fails.
 * @param work - the calls and the success notice.
 * @returns true when the work succeeded.
 */
export async function attempt(
  ctx: RoomCommandContext,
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

/** A destructive change waiting for the user's confirmation. */
export interface Confirmation {
  title: string;
  body: string;
  label: string;
  failTitle: string;
  apply: () => Promise<void>;
}

/**
 * A 409 means the card was made for a room that changed since: it is taken away, and the room
 * the UI shows is brought up to date (from the conflict, else by a refetch).
 * @returns true when the card went stale.
 */
async function staleCard(ctx: RoomCommandContext, card: NoticeCard, error: unknown) {
  if (!(error instanceof ApiError) || error.status !== HTTP_CONFLICT) return false;
  ctx.withdraw(card);
  if (!conflictRoom(error)) await refreshRoom(ctx);
  return true;
}

/**
 * Shows a card whose button applies the change once; a failed change can be pressed again, but a
 * refused stale one (409) is cleared and the current room shown.
 * @param ctx - the room context.
 * @param confirmation - the card's copy and the change.
 */
export function confirmAction(ctx: RoomCommandContext, confirmation: Confirmation): void {
  const { title, body, label, failTitle, apply } = confirmation;
  let sent = false;
  const fail = async (error: unknown): Promise<void> => {
    sent = await staleCard(ctx, card, error);
    reportFailure(ctx, failTitle, error, sent ? RUN_AGAIN_TEXT : TRY_AGAIN_TEXT);
  };
  const run = (): void => {
    if (sent) return;
    sent = true;
    void apply().catch(fail);
  };
  const card: NoticeCard = { title, body, actions: [{ label, run }] };
  ctx.notify(card);
}

/** Refetches the room so the UI shows what the Platform keeps (it may move the lead). */
export async function refreshRoom(ctx: RoomCommandContext): Promise<void> {
  let room: Room;
  try {
    room = await ctx.api.getRoom(ctx.room.id);
  } catch {
    // The change itself was saved; as in the member list, a failed refresh is ignored.
    return;
  }
  ctx.onRoomChange(room);
}

function bareHandle(handle: string): string {
  return handle.replace(/^@+/, '').toLowerCase();
}

/**
 * The agent named by the command's only argument, an '@handle', compared case-insensitively.
 * Notifies and returns undefined when the argument is missing, extra or names nobody.
 * @param ctx - the room context.
 * @param args - the command arguments.
 * @param usage - the usage line, e.g. '/invite @handle'.
 * @returns the agent, if any.
 */
export function namedAgent(
  ctx: RoomCommandContext,
  args: CommandArgs,
  usage: string,
): Agent | undefined {
  const { handle, text } = args;
  if (handle === undefined || text !== '') {
    ctx.notify({ title: `Usage: ${usage}`, tone: 'error' });
    return undefined;
  }
  const wanted = bareHandle(handle);
  // Members first: they are who a command about this room most likely means.
  const known = [...ctx.members, ...ctx.agents];
  const agent = known.find((candidate) => bareHandle(candidate.handle) === wanted);
  if (!agent) ctx.notify({ title: `No agent named ${formatHandle(handle)}`, tone: 'error' });
  return agent;
}

/** Like {@link namedAgent}, but the agent must be a member of the room. */
export function namedMember(
  ctx: RoomCommandContext,
  args: CommandArgs,
  usage: string,
): Agent | undefined {
  const agent = namedAgent(ctx, args, usage);
  if (!agent || ctx.members.some((member) => member.id === agent.id)) return agent;
  const title = `${formatHandle(agent.handle)} is not in this room`;
  ctx.notify({ title, tone: 'error' });
  return undefined;
}
