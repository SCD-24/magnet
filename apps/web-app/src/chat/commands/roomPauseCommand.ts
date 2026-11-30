import { ApiError } from '../../api';
import { PAUSE_EFFECT_TEXT } from '../droppedNotes';
import { attempt, confirmAction, refreshRoom, roomCommand } from './roomCommandSupport';
import type { RoomCommandContext } from './types';

const HTTP_CONFLICT = 409;

/** Title of the notice refusing to pause or resume an archived room. */
export const ROOM_ARCHIVED_TITLE = 'This room is archived';
/** Title of the notice of a room that is already paused. */
export const ALREADY_PAUSED_TITLE = 'This room is already paused';
const ALREADY_PAUSED_BODY = 'Type /resume to continue.';
const FAIL_TITLE = "Couldn't pause the room";

function isArchivedRefusal(error: unknown): boolean {
  return (
    error instanceof ApiError && error.status === HTTP_CONFLICT && error.reason === 'room_archived'
  );
}

/** Pauses the room once confirmed; an archive that raced the confirmation is refused clearly. */
async function applyPause(ctx: RoomCommandContext): Promise<void> {
  try {
    const result = await ctx.api.pauseRoom(ctx.room.id);
    if (result.alreadyPaused) {
      return ctx.notify({ title: ALREADY_PAUSED_TITLE, body: ALREADY_PAUSED_BODY });
    }
    ctx.notify({ title: 'Room paused', body: PAUSE_EFFECT_TEXT });
  } catch (error) {
    if (!isArchivedRefusal(error)) throw error;
    ctx.notify({
      title: ROOM_ARCHIVED_TITLE,
      body: 'An archived room cannot be paused.',
      tone: 'error',
    });
    await refreshRoom(ctx);
  }
}

async function pause(ctx: RoomCommandContext): Promise<void> {
  if (ctx.room.archived_at !== null) {
    return ctx.notify({ title: ROOM_ARCHIVED_TITLE, tone: 'error' });
  }
  await attempt(ctx, FAIL_TITLE, async () => {
    const detail = await ctx.api.getRoom(ctx.room.id);
    if (detail.active_pause) {
      return ctx.notify({ title: ALREADY_PAUSED_TITLE, body: ALREADY_PAUSED_BODY });
    }
    confirmAction(ctx, {
      title: `Pause ${ctx.room.title}?`,
      body: PAUSE_EFFECT_TEXT,
      label: 'Pause room',
      failTitle: FAIL_TITLE,
      apply: () => applyPause(ctx),
    });
  });
}

/** /pause: stops the room's agents from starting new work until /resume (asks first). */
export const roomPauseCommand = roomCommand(
  { name: 'pause', description: 'Pause this room until /resume' },
  pause,
);
