import type { Theme } from '@magnet/api-contract';

/** localStorage key of the theme hint; absent means Auto. */
export const THEME_HINT_KEY = 'magnet.theme';

/**
 * Reads the stored theme hint; tolerates missing, invalid or unavailable storage.
 * @returns the hint, `auto` when none is stored.
 */
export function readThemeHint(): Theme {
  try {
    const value = window.localStorage.getItem(THEME_HINT_KEY);
    return value === 'light' || value === 'dark' ? value : 'auto';
  } catch {
    return 'auto';
  }
}

/**
 * Stores the theme hint (`auto` removes it); storage failures are ignored.
 * @param theme - the theme to remember.
 */
export function writeThemeHint(theme: Theme): void {
  try {
    if (theme === 'auto') window.localStorage.removeItem(THEME_HINT_KEY);
    else window.localStorage.setItem(THEME_HINT_KEY, theme);
  } catch {
    // Storage blocked or full: the hint is a convenience only.
  }
}
