import { RAIL_KEY_PREFIX, loadIds, railKey, saveIds } from './railPrefs';

beforeEach(() => window.localStorage.clear());
afterEach(() => jest.restoreAllMocks());

describe('railPrefs', () => {
  it('round-trips ids under magnet.rail.<kind>.<scope>', () => {
    saveIds('hidden', 'ann', ['a', 'b']);
    expect(window.localStorage.getItem(`${RAIL_KEY_PREFIX}hidden.ann`)).toBe('["a","b"]');
    expect(railKey('unread', 'ann')).toBe('magnet.rail.unread.ann');
    expect(loadIds('hidden', 'ann')).toEqual(['a', 'b']);
    expect(loadIds('unread', 'ann')).toEqual([]);
  });

  it('treats corrupt or non-array JSON as empty', () => {
    window.localStorage.setItem(railKey('hidden', 'ann'), '{not json');
    expect(loadIds('hidden', 'ann')).toEqual([]);
    window.localStorage.setItem(railKey('hidden', 'ann'), '{"a":1}');
    expect(loadIds('hidden', 'ann')).toEqual([]);
  });

  it('swallows unavailable storage', () => {
    jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });
    expect(loadIds('hidden', 'ann')).toEqual([]);
    expect(() => saveIds('hidden', 'ann', ['a'])).not.toThrow();
  });
});
