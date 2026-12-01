/** Prefix of the localStorage keys: `magnet.nudge.<name>.<scope>`. */
export const NUDGE_KEY_PREFIX = 'magnet.nudge.';

/** Storage key of the "Add a teammate" card's dismissal for one user. */
export function teammateNudgeKey(scope: string): string {
  return NUDGE_KEY_PREFIX + 'teammate.' + scope;
}

/**
 * Whether the user dismissed the "Add a teammate" card. Missing, corrupt or unavailable storage
 * counts as not dismissed.
 * @param scope - who the choice belongs to (the username).
 * @returns true once "Not now" was pressed.
 */
export function teammateNudgeDismissed(scope: string): boolean {
  try {
    return window.localStorage.getItem(teammateNudgeKey(scope)) === 'dismissed';
  } catch {
    return false;
  }
}

/**
 * Remembers that the user dismissed the card; a storage failure (quota, private mode) is ignored
 * and the card stays gone for this session only.
 * @param scope - who the choice belongs to.
 */
export function dismissTeammateNudge(scope: string): void {
  try {
    window.localStorage.setItem(teammateNudgeKey(scope), 'dismissed');
  } catch {
    // Gone for this session only.
  }
}
