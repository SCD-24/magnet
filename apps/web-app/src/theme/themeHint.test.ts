import { THEME_HINT_KEY, readThemeHint, writeThemeHint } from './themeHint';

afterEach(() => {
  jest.restoreAllMocks();
  window.localStorage.clear();
});

describe('themeHint', () => {
  it('round-trips light and dark', () => {
    writeThemeHint('dark');
    expect(window.localStorage.getItem(THEME_HINT_KEY)).toBe('dark');
    expect(readThemeHint()).toBe('dark');
    writeThemeHint('light');
    expect(readThemeHint()).toBe('light');
  });

  it('removes the key for auto', () => {
    writeThemeHint('dark');
    writeThemeHint('auto');
    expect(window.localStorage.getItem(THEME_HINT_KEY)).toBeNull();
    expect(readThemeHint()).toBe('auto');
  });

  it('treats an unknown stored value as auto', () => {
    window.localStorage.setItem(THEME_HINT_KEY, 'neon');
    expect(readThemeHint()).toBe('auto');
  });

  it('survives storage that throws', () => {
    const boom = (): never => {
      throw new Error('blocked');
    };
    jest.spyOn(Storage.prototype, 'getItem').mockImplementation(boom);
    jest.spyOn(Storage.prototype, 'setItem').mockImplementation(boom);
    jest.spyOn(Storage.prototype, 'removeItem').mockImplementation(boom);
    expect(readThemeHint()).toBe('auto');
    expect(() => writeThemeHint('dark')).not.toThrow();
    expect(() => writeThemeHint('auto')).not.toThrow();
  });
});
