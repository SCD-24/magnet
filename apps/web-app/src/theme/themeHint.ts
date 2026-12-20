import type { Theme } from '@magnet/api-contract';

export const THEME_HINT_KEY = 'magnet.theme';

export function readThemeHint(): Theme {
  try {
    const value = window.localStorage.getItem(THEME_HINT_KEY);
    return value === 'light' || value === 'dark' ? value : 'auto';
  } catch {
    return 'auto';
  }
}

export function writeThemeHint(theme: Theme): void {
  try {
    if (theme === 'auto') window.localStorage.removeItem(THEME_HINT_KEY);
    else window.localStorage.setItem(THEME_HINT_KEY, theme);
  } catch {}
}
