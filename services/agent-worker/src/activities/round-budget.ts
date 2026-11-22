/**
 * The tool-round cap of a step, and the reminders the agent sees as it nears it. The default cap is
 * 200 (config.ts). With AGENT_MAX_TOOL_ROUNDS=0, an explicit operator opt-out, the cap is Infinity:
 * no reminder is due and no wrap-up call is made, so a step runs until it replies, runs out of wall
 * time (it then continues in a fresh attempt), exhausts the agent's spend budget or is cancelled.
 */
import { PLATFORM_MARK } from '@magnet/runtime-contracts';
import type { ModelMessage } from '@magnet/runtime-contracts';
import type { CheckpointRound, CheckpointState, StepCheckpoint } from './checkpoint.js';
import { restore, roundRecord } from './step-checkpoint.js';

/** Rounds left at the first reminder. */
const FIRST_REMINDER_LEFT = 10;
/** Rounds left at the second reminder. */
const SECOND_REMINDER_LEFT = 5;
/** Rounds left at the third reminder; the last one shows with one round left. */
const THIRD_REMINDER_LEFT = 2;

/** Rounds left after which the agent is reminded of its budget. */
export const REMINDER_ROUNDS_LEFT: readonly number[] = [
  FIRST_REMINDER_LEFT,
  SECOND_REMINDER_LEFT,
  THIRD_REMINDER_LEFT,
  1,
];

/** Marks a reminder as the platform's own text, not tool output; untrusted wrappers neutralise it. */
export { PLATFORM_MARK };

/**
 * The tool-round cap of a step.
 * @param deps - the activity deps; `maxToolRounds` is AGENT_MAX_TOOL_ROUNDS when set.
 * @returns the configured cap; Infinity (no cap) when it is 0 or absent (the config default is 200).
 */
export function toolRoundCap(deps: { maxToolRounds?: number | undefined }): number {
  const cap = deps.maxToolRounds;
  return cap === undefined || cap <= 0 ? Infinity : cap;
}

/**
 * The budget reminder due after round `roundIndex` (zero-based) of a step capped at `cap` rounds.
 * @param roundIndex - the round that just ran.
 * @param cap - the step's tool-round cap.
 * @returns the reminder text when exactly 10, 5, 2 or 1 rounds are left, else undefined.
 */
export function roundReminder(roundIndex: number, cap: number): string | undefined {
  const left = cap - roundIndex - 1;
  if (!REMINDER_ROUNDS_LEFT.includes(left)) return undefined;
  const rounds = left === 1 ? 'tool round' : 'tool rounds';
  return (
    `${PLATFORM_MARK} ${String(left)} ${rounds} left in this step. Finish the most important ` +
    'part now; if you cannot finish, stop and report what is done and what is left.'
  );
}

/** `message` with the reminder of `roundIndex` as a text block after its tool results, if one is due. */
function withReminder(message: ModelMessage, roundIndex: number, cap: number): ModelMessage {
  const text = roundReminder(roundIndex, cap);
  if (text === undefined || message.role !== 'user') return message;
  return { ...message, blocks: [...message.blocks, { type: 'text', text }] };
}

/**
 * Add the reminder due after round `roundIndex` to the newest message, the round's tool results.
 * It goes after the tool_result blocks, so it is outside their untrusted-output wrapper, and only
 * the newest message changes, so the cached prefix of earlier messages stays byte-identical. A
 * round without results (its last message is the assistant's) gets no reminder.
 * @param messages - the conversation; its last element is replaced, earlier ones are untouched.
 * @param roundIndex - the round that just ran.
 * @param cap - the step's tool-round cap.
 */
export function remindRounds(messages: ModelMessage[], roundIndex: number, cap: number): void {
  const last = messages[messages.length - 1];
  if (last !== undefined) messages[messages.length - 1] = withReminder(last, roundIndex, cap);
}

/**
 * End a tool round that did not suspend: add its reminder (see `remindRounds`), then make the
 * record its checkpoint saves from the messages it appended.
 * @param messages - the conversation; the round's messages start at index `before`.
 * @param before - the conversation length before the round's assistant message.
 * @param roundIndex - the round that just ran.
 * @param cap - the step's tool-round cap.
 * @returns the round's checkpoint record (tool_result blocks only; the reminder is re-added on restore).
 */
export function endRound(
  messages: ModelMessage[],
  before: number,
  roundIndex: number,
  cap: number,
): CheckpointRound {
  remindRounds(messages, roundIndex, cap);
  return roundRecord(roundIndex, messages.slice(before));
}

/**
 * Rebuild the checkpointed rounds on top of `messages` (see `restore`) with the reminders each
 * round added, so a retried attempt sends the same conversation as the attempt that saved them.
 * A checkpoint keeps only tool_result blocks, and each round's reminder follows from its index.
 * @param checkpoint - the step's checkpoint; absent = nothing is restored.
 * @param messages - the starting conversation; the restored rounds are appended to it.
 * @param cap - the step's tool-round cap.
 * @returns the loaded checkpoint state, as `restore` returns it.
 */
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
