import { PLATFORM_MARK } from '@magnet/runtime-contracts';
import type { ModelMessage } from '@magnet/runtime-contracts';
import type { CheckpointRound, CheckpointState, StepCheckpoint } from './checkpoint.js';
import { restore, roundRecord } from './step-checkpoint.js';

const FIRST_REMINDER_LEFT = 10;
const SECOND_REMINDER_LEFT = 5;
const THIRD_REMINDER_LEFT = 2;

export const REMINDER_ROUNDS_LEFT: readonly number[] = [
  FIRST_REMINDER_LEFT,
  SECOND_REMINDER_LEFT,
  THIRD_REMINDER_LEFT,
  1,
];

export { PLATFORM_MARK };

export function toolRoundCap(deps: { maxToolRounds?: number | undefined }): number {
  const cap = deps.maxToolRounds;
  return cap === undefined || cap <= 0 ? Infinity : cap;
}

export function roundReminder(roundIndex: number, cap: number): string | undefined {
  const left = cap - roundIndex - 1;
  if (!REMINDER_ROUNDS_LEFT.includes(left)) return undefined;
  const rounds = left === 1 ? 'tool round' : 'tool rounds';
  return (
    `${PLATFORM_MARK} ${String(left)} ${rounds} left in this step. Finish the most important ` +
    'part now; if you cannot finish, stop and report what is done and what is left.'
  );
}

function withReminder(message: ModelMessage, roundIndex: number, cap: number): ModelMessage {
  const text = roundReminder(roundIndex, cap);
  if (text === undefined || message.role !== 'user') return message;
  return { ...message, blocks: [...message.blocks, { type: 'text', text }] };
}

export function remindRounds(messages: ModelMessage[], roundIndex: number, cap: number): void {
  const last = messages[messages.length - 1];
  if (last !== undefined) messages[messages.length - 1] = withReminder(last, roundIndex, cap);
}

export function endRound(
  messages: ModelMessage[],
  before: number,
  roundIndex: number,
  cap: number,
): CheckpointRound {
  remindRounds(messages, roundIndex, cap);
  return roundRecord(roundIndex, messages.slice(before));
}

export async function restoreWithReminders(
  checkpoint: StepCheckpoint | undefined,
  messages: ModelMessage[],
  cap: number,
): Promise<CheckpointState | undefined> {
  let at = messages.length;
  const saved = await restore(checkpoint, messages);
  for (const round of saved?.rounds ?? []) {
    at += 1;
    if (round.results.length === 0) continue;
    const results = messages[at];
    if (results !== undefined) messages[at] = withReminder(results, round.roundIndex, cap);
    at += 1;
  }
  return saved;
}
