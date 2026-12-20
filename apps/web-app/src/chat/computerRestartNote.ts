export const TYPE_COMPUTER_RESTARTED = 'thread.computer_restarted';
export const RESTART_FALLBACK_REASON = 'computer.restart_fallback';
export const RESTART_ROUTINE_REASON = 'computer.restart_routine';
export const RESTART_FALLBACK_TEXT =
  'Your computer had to restart. Open windows and running programs were lost. Files are kept.';
export const RESTART_ROUTINE_TEXT =
  'Your computer restarted for a routine security refresh. Open windows were closed. Files in your home folder are kept.';

export function restartNote(kind: unknown): { reason: string; text: string } {
  if (kind === 'routine') return { reason: RESTART_ROUTINE_REASON, text: RESTART_ROUTINE_TEXT };
  return { reason: RESTART_FALLBACK_REASON, text: RESTART_FALLBACK_TEXT };
}

export function isRestartReason(reason: string | undefined): boolean {
  return reason === RESTART_FALLBACK_REASON || reason === RESTART_ROUTINE_REASON;
}
