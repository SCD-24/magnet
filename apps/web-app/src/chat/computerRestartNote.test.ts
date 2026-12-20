import {
  RESTART_FALLBACK_REASON,
  RESTART_FALLBACK_TEXT,
  RESTART_ROUTINE_REASON,
  RESTART_ROUTINE_TEXT,
} from './computerRestartNote';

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
    expect(RESTART_ROUTINE_TEXT).toBe(
      'Your computer restarted for a routine security refresh. Open windows were closed. Files in your home folder are kept.',
    );
  });

  it.each([RESTART_FALLBACK_TEXT, RESTART_ROUTINE_TEXT])(
    'names no snapshot and no reason code: %s',
    (text) => {
      expect(text.toLowerCase()).not.toContain('snapshot');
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
