import type { Theme } from '@magnet/api-contract';
import { writeThemeHint } from './themeHint';

/**
 * Applies a theme to the document and keeps the stored hint in step.
 * `light` and `dark` force that theme; `auto` removes the attribute so the device decides.
 * @param theme - the theme to apply.
 */
export function applyTheme(theme: Theme): void {
  const root = document.documentElement;
  if (theme === 'auto') delete root.dataset.theme;
  else root.dataset.theme = theme;
  writeThemeHint(theme);
}
