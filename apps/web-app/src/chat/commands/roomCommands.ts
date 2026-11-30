import { titleProblem } from '../RenameRoomDialog';
import { attempt, confirmAction, roomCommand } from './roomCommandSupport';
import { roomMemberCommands } from './roomMemberCommands';
import { roomPauseCommand } from './roomPauseCommand';
import { roomResumeCommand } from './roomResumeCommand';
import type { CommandArgs, RoomCommandContext, SlashCommand } from './types';

async function rename(ctx: RoomCommandContext, args: CommandArgs): Promise<void> {
  // `raw`, not `text`: a name may start with '@'. A name is one line, as in the rename dialog.
  const title = args.raw.replace(/\s*[\r\n]+\s*/g, ' ');
  const problem = titleProblem(title);
  if (problem) return ctx.notify({ title: problem, tone: 'error' });
  const { id, version, title: current } = ctx.room;
  if (title === current) return ctx.notify({ title: 'The room already has that name' });
  await attempt(ctx, "Couldn't rename the room", async () => {
    ctx.onRoomChange(await ctx.api.updateRoom(id, version, { title }));
    ctx.notify({ title: `Room renamed to ${title}` });
  });
}

function archive(ctx: RoomCommandContext): void {
  const { id, version, title, archived_at: archivedAt } = ctx.room;
  if (archivedAt !== null) return ctx.notify({ title: 'This room is already archived' });
  confirmAction(ctx, {
    title: `Archive ${title}?`,
    body: 'Nobody can post in an archived room. You can unarchive it from the room list.',
    label: 'Archive room',
    failTitle: "Couldn't archive the room",
    apply: async () => {
      ctx.onRoomChange(await ctx.api.updateRoom(id, version, { archived: true }));
      ctx.notify({ title: 'Room archived' });
    },
  });
}

/** The room-only commands. */
export const roomCommands: readonly SlashCommand[] = [
  ...roomMemberCommands,
  roomCommand(
    { name: 'rename', argsHint: '<name>', freeText: true, description: 'Rename this room' },
    rename,
  ),
  roomCommand({ name: 'archive', description: 'Archive this room' }, archive),
  roomPauseCommand,
  roomResumeCommand,
];
