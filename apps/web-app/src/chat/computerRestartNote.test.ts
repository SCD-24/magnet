import {
  RESTART_FALLBACK_REASON,
  RESTART_FALLBACK_TEXT,
  RESTART_ROUTINE_REASON,
  RESTART_ROUTINE_TEXT,
} from './computerRestartNote';

/**
 * Wording that says or implies the computer is up. `computer.restore_fell_back` can be appended
 * before the desktop-ready step fails (infosec-mag's note on #182), so the notice may sit in a
 * thread whose computer never came up: it reports what happened to the old state, never the state
 * now. Bare "running" is allowed, as in "running programs were lost"; only the claims are matched.
 */
const CLAIMS_COMPUTER_IS_UP =
  /\b(now|again|ready|back|online|available|working|resumed|up and running|is running|are running|running again|is up|is started|has started)\b/i;

describe('computer restart note copy', () => {
  it.each([RESTART_FALLBACK_TEXT, RESTART_ROUTINE_TEXT])(
    'never says the computer is running, ready or back: %s',
    (text) => {
      expect(text).not.toMatch(CLAIMS_COMPUTER_IS_UP);
    },
  );

  it.each([
    'Your computer had to restart. It is running now.',
    'Your computer restarted and is up and running.',
    'Your computer is back online.',
    'Your computer is ready.',
    'Your computer is available again.',
    'Your computer is working.',
    'Your computer is running again.',
    'Your computer resumed.',
    'Your computer is up.',
  ])('the guard catches the claim: %s', (text) => {
    expect(text).toMatch(CLAIMS_COMPUTER_IS_UP);
  });

  it('the guard allows "running programs" as the fallback line says it', () => {
    expect(RESTART_FALLBACK_TEXT).toContain('running programs');
  });

  it('says only what is true of the routine cold boot: windows closed, home folder kept', () => {
    // Files outside /home live on the root disk, which a cold boot may replace from the image.
    expect(RESTART_ROUTINE_TEXT).toBe(
      'Your computer restarted for a routine security refresh. Open windows were closed. Files in your home folder are kept.',
    );
  });

  it.each([RESTART_FALLBACK_TEXT, RESTART_ROUTINE_TEXT])(
    'names no snapshot and no reason code: %s',
    (text) => {
      expect(text.toLowerCase()).not.toContain('snapshot');
      // The note reasons and the computer.restore_fell_back reasons (runtime-contracts).
      const codes = [
        RESTART_FALLBACK_REASON,
        RESTART_ROUTINE_REASON,
        'identity_renewal',
        'no_snapshot',
        'snapshot_refused',
        'snapshot_rejected',
        'after_consume',
        'owner_mismatch',
      ];
      for (const code of codes) expect(text).not.toContain(code);
      expect(text).not.toContain('_');
    },
  );
});
