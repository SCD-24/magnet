import type { Room } from '@magnet/api-contract';
import { ApiError, describeApiError, isUnauthorized, type Agent } from '../../api';
import { conflictRoom } from '../../roomsApi';
import { formatHandle } from '../handle';
import { ARCHIVE_CONFLICT_TEXT } from '../roomAnnouncement';
import { MEMBER_LIMIT_NOTICE } from '../useRoomMembership';
import type { CommandArgs, NoticeCard, RoomCommandContext, SlashCommand } from './types';

const HTTP_CONFLICT = 409;

export const TRY_AGAIN_TEXT = 'Try again.';
export const RUN_AGAIN_TEXT = 'The room changed. Run the command again.';

type RoomRun = (ctx: RoomCommandContext, args: CommandArgs) => void | Promise<void>;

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

export interface Confirmation {
  title: string;
  body: string;
  label: string;
  failTitle: string;
  apply: () => Promise<void>;
}

async function staleCard(ctx: RoomCommandContext, card: NoticeCard, error: unknown) {
  if (!(error instanceof ApiError) || error.status !== HTTP_CONFLICT) return false;
  ctx.withdraw(card);
  if (!conflictRoom(error)) await refreshRoom(ctx);
  return true;
}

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

export async function refreshRoom(ctx: RoomCommandContext): Promise<void> {
  let room: Room;
  try {
    room = await ctx.api.getRoom(ctx.room.id);
  } catch {
    return;
  }
  ctx.onRoomChange(room);
}

function bareHandle(handle: string): string {
  return handle.replace(/^@+/, '').toLowerCase();
}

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
  const known = [...ctx.members, ...ctx.agents];
  const agent = known.find((candidate) => bareHandle(candidate.handle) === wanted);
  if (!agent) ctx.notify({ title: `No agent named ${formatHandle(handle)}`, tone: 'error' });
  return agent;
}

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
