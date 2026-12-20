import { userUlid, workItemStateSchema } from '@magnet/runtime-contracts';
import type { RunContext, WorkItemChange } from '@magnet/runtime-contracts';

export const WORK_ITEMS_CHANGED_MAX_LINES = 10;

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const REV_MAX = 1_000_000_000;
const HANDLE_MAX = 64;

const INTRO =
  'Work items you assigned, own or wait on that another agent changed since your previous task started. ' +
  'Only ids, states and handles are shown here; the items themselves are not.';
const OUTRO = 'Use work_item show for details.';

function plainName(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, '').slice(0, HANDLE_MAX);
}

function checked(change: WorkItemChange): WorkItemChange | undefined {
  const ok =
    userUlid.safeParse(change.itemId).success &&
    userUlid.safeParse(change.actorId).success &&
    workItemStateSchema.safeParse(change.from).success &&
    workItemStateSchema.safeParse(change.to).success &&
    Number.isInteger(change.rev) &&
    change.rev >= 1 &&
    change.rev <= REV_MAX &&
    ISO_TIME.test(change.at);
  return ok ? change : undefined;
}

function line(change: WorkItemChange): string {
  const handle = plainName(change.actorHandle ?? '');
  const actor = handle === '' ? `agent ${change.actorId}` : `@${handle}`;
  const notes = [
    change.refChanged === true ? 'ref changed' : '',
    change.handedOff === true ? 'handed off' : '',
  ];
  const note = notes
    .filter((n) => n !== '')
    .map((n) => ` (${n})`)
    .join('');
  return `- item ${change.itemId} rev ${String(change.rev)}: ${change.from} → ${change.to} by ${actor} at ${change.at}${note}`;
}

export function workItemsChangedBlock(context: RunContext): string {
  const lines = (context.workItemsChanged ?? [])
    .flatMap((c) => checked(c) ?? [])
    .slice(0, WORK_ITEMS_CHANGED_MAX_LINES)
    .map(line);
  if (lines.length === 0) return '';
  return [INTRO, '<work_items_changed>', ...lines, OUTRO, '</work_items_changed>'].join('\n');
}
