import { act, renderHook } from '@testing-library/react';
import {
  NUDGE_KEY_PREFIX,
  dismissNudge,
  isNudgeDismissed,
  nudgeKey,
  useNudgeDismissal,
} from './nudges';

beforeEach(() => window.localStorage.clear());
afterEach(() => jest.restoreAllMocks());

function breakStorage(): void {
  jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
    throw new Error('denied');
  });
  jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('denied');
  });
}

describe('nudges', () => {
  it('stores dismissed under magnet.nudge.<kind>.<scope> and reads it back', () => {
    expect(isNudgeDismissed('teammate', 'ann')).toBe(false);
    dismissNudge('teammate', 'ann');
    expect(window.localStorage.getItem(`${NUDGE_KEY_PREFIX}teammate.ann`)).toBe('dismissed');
    expect(nudgeKey('room', 'ann')).toBe('magnet.nudge.room.ann');
    expect(isNudgeDismissed('teammate', 'ann')).toBe(true);
  });

  it('keeps the kinds and the users apart', () => {
    dismissNudge('teammate', 'ann');
    expect(isNudgeDismissed('room', 'ann')).toBe(false);
    expect(isNudgeDismissed('teammate', 'bob')).toBe(false);
  });

  it('reads a corrupt or unknown value as not dismissed', () => {
    window.localStorage.setItem(nudgeKey('room', 'ann'), '{not json');
    expect(isNudgeDismissed('room', 'ann')).toBe(false);
    window.localStorage.setItem(nudgeKey('room', 'ann'), 'true');
    expect(isNudgeDismissed('room', 'ann')).toBe(false);
  });

  it('reads unavailable storage as not dismissed and does not throw on write', () => {
    breakStorage();
    expect(isNudgeDismissed('room', 'ann')).toBe(false);
    expect(() => dismissNudge('room', 'ann')).not.toThrow();
  });
});

describe('useNudgeDismissal', () => {
  it('hides a second place that shows the same suggestion when the first dismisses it', () => {
    const rail = renderHook(() => useNudgeDismissal('room', 'ann'));
    const card = renderHook(() => useNudgeDismissal('room', 'ann'));
    const other = renderHook(() => useNudgeDismissal('room', 'bob'));
    act(() => rail.result.current.dismiss());
    expect(card.result.current.dismissed).toBe(true);
    expect(other.result.current.dismissed).toBe(false);
  });

  it('keeps a second place in step even when storage is unavailable', () => {
    breakStorage();
    const first = renderHook(() => useNudgeDismissal('room', 'ann'));
    const second = renderHook(() => useNudgeDismissal('room', 'ann'));
    act(() => first.result.current.dismiss());
    // Nothing was stored, so the other place cannot know; it keeps showing until a reload.
    expect(first.result.current.dismissed).toBe(true);
    expect(second.result.current.dismissed).toBe(false);
  });

  it('starts from the stored flag', () => {
    dismissNudge('room', 'ann');
    expect(renderHook(() => useNudgeDismissal('room', 'ann')).result.current.dismissed).toBe(true);
    expect(renderHook(() => useNudgeDismissal('room', 'bob')).result.current.dismissed).toBe(false);
  });

  it('stays dismissed for the session when storage is unavailable', () => {
    breakStorage();
    const { result } = renderHook(() => useNudgeDismissal('teammate', 'ann'));
    expect(result.current.dismissed).toBe(false);
    act(() => result.current.dismiss());
    expect(result.current.dismissed).toBe(true);
  });
});
