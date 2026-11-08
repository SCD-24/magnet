import { applyTheme } from './applyTheme';
import { THEME_HINT_KEY } from './themeHint';

afterEach(() => {
  delete document.documentElement.dataset.theme;
  window.localStorage.clear();
});

describe('applyTheme', () => {
  it.each(['light', 'dark'] as const)('sets data-theme and the hint for %s', (theme) => {
    applyTheme(theme);
    expect(document.documentElement.dataset.theme).toBe(theme);
    expect(window.localStorage.getItem(THEME_HINT_KEY)).toBe(theme);
  });

  it('removes data-theme and the hint for auto', () => {
    applyTheme('dark');
    applyTheme('auto');
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false);
    expect(window.localStorage.getItem(THEME_HINT_KEY)).toBeNull();
  });
});
