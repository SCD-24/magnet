import type { Theme } from '@magnet/api-contract';
import { writeThemeHint } from './themeHint';

export function applyTheme(theme: Theme): void {
  const root = document.documentElement;
  if (theme === 'auto') delete root.dataset.theme;
  else root.dataset.theme = theme;
  writeThemeHint(theme);
}
