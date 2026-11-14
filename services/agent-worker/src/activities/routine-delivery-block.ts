import type { RunContext } from '@magnet/runtime-contracts';
import { escapeField } from './environment-block.js';

/** The last line a routine run ends with when nothing changed since its previous run. */
export const NO_UPDATE_MARKER = 'NO_UPDATE';

/** Where the result is posted: the chat, or the room (by title when the context lists it). */
function destination(context: RunContext): string {
  const delivery = context.routineDelivery;
  if (delivery === undefined || delivery.kind === 'chat') return 'your chat with the user';
  const title = context.rooms?.find((r) => r.id === delivery.roomId)?.title;
  return title === undefined ? 'the room' : `the room "${escapeField(title)}"`;
}

/**
 * The guidance of a routine run whose result is posted to the user's chat or a room: where it is
 * posted, and the NO_UPDATE last line for a run with nothing new. It depends on the routine and
 * room, so it belongs in the volatile context.
 * @param context - the run context built by agent-runtime.
 * @returns the block; empty for runs-only delivery and for turns that are not routine runs.
 */
export function routineDeliveryBlock(context: RunContext): string {
  if (context.routineDelivery === undefined) return '';
  return [
    `This is a routine run. Your reply is posted to ${destination(context)}.`,
    `If nothing has changed since your last run, end with a last line that is exactly ${NO_UPDATE_MARKER} and the reply is not posted.`,
    'If the routine prompt says to always report, report every time and do not use it.',
  ].join(' ');
}
