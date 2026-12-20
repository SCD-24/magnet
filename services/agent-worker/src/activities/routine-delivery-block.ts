import type { RunContext } from '@magnet/runtime-contracts';
import { escapeField } from './environment-block.js';

export const NO_UPDATE_MARKER = 'NO_UPDATE';

function destination(context: RunContext): string {
  const delivery = context.routineDelivery;
  if (delivery === undefined || delivery.kind === 'chat') return 'your chat with the user';
  const title = context.rooms?.find((r) => r.id === delivery.roomId)?.title;
  return title === undefined ? 'the room' : `the room "${escapeField(title)}"`;
}

export function routineDeliveryBlock(context: RunContext): string {
  if (context.routineDelivery === undefined) return '';
  return [
    `This is a routine run. Your reply is posted to ${destination(context)}.`,
    `If nothing has changed since your last run, end with a last line that is exactly ${NO_UPDATE_MARKER} and the reply is not posted.`,
    'If the routine prompt says to always report, report every time and do not use it.',
  ].join(' ');
}
