import {
  RESTART_FALLBACK_REASON,
  RESTART_FALLBACK_TEXT,
  RESTART_ROUTINE_REASON,
  RESTART_ROUTINE_TEXT,
} from './computerRestartNote';

describe('computer restart note copy', () => {
  it.each([RESTART_FALLBACK_TEXT, RESTART_ROUTINE_TEXT])(
    'never says the computer is running, ready or back: %s',
    (text) => {
      expect(text).not.toMatch(/\b(now|again|ready|back)\b|is running/i);
    },
  );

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
