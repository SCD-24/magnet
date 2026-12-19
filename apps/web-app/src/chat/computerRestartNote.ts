/** Event agent-runtime appends to a thread once the user's computer had a cold boot. */
export const TYPE_COMPUTER_RESTARTED = 'thread.computer_restarted';
/** Reason of the note when the computer could not resume and had to restart. */
export const RESTART_FALLBACK_REASON = 'computer.restart_fallback';
/** Reason of the note when the computer restarted for a routine identity renewal. */
export const RESTART_ROUTINE_REASON = 'computer.restart_routine';
/** Copy of the note after a fallback restart. Fixed text: no payload field is shown. */
export const RESTART_FALLBACK_TEXT =
  'Your computer had to restart. Open windows and running programs were lost. Files are kept.';
/** Copy of the note after a routine restart. Fixed text: no payload field is shown. */
export const RESTART_ROUTINE_TEXT =
  'Your computer restarted for a routine security refresh. Open windows were closed. Files in your home folder are kept.';

/** The reason and text of the note for a payload `kind`; any kind but `routine` is a fallback. */
export function restartNote(kind: unknown): { reason: string; text: string } {
  if (kind === 'routine') return { reason: RESTART_ROUTINE_REASON, text: RESTART_ROUTINE_TEXT };
  return { reason: RESTART_FALLBACK_REASON, text: RESTART_FALLBACK_TEXT };
}

/** True for a note a computer restart left in the thread. */
export function isRestartReason(reason: string | undefined): boolean {
  return reason === RESTART_FALLBACK_REASON || reason === RESTART_ROUTINE_REASON;
}
