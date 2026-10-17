import { act, renderHook } from '@testing-library/react';
import { useMediaQuery } from './useMediaQuery';

type Listener = (event: { matches: boolean }) => void;

function stubMatchMedia(matches: boolean) {
  const listeners = new Set<Listener>();
  window.matchMedia = jest.fn().mockImplementation(() => ({
    matches,
    addEventListener: (_type: string, cb: Listener) => listeners.add(cb),
    removeEventListener: (_type: string, cb: Listener) => listeners.delete(cb),
  })) as never;
  return {
    emit: (next: boolean) => listeners.forEach((cb) => cb({ matches: next })),
    listeners,
  };
}

afterEach(() => {
  delete (window as { matchMedia?: unknown }).matchMedia;
});

describe('useMediaQuery', () => {
  it('is false when matchMedia is missing', () => {
    const { result } = renderHook(() => useMediaQuery('(max-width: 10px)'));
    expect(result.current).toBe(false);
  });

  it('reads the query and follows changes', () => {
    const { emit } = stubMatchMedia(true);
    const { result } = renderHook(() => useMediaQuery('(max-width: 10px)'));
    expect(window.matchMedia).toHaveBeenCalledWith('(max-width: 10px)');
    expect(result.current).toBe(true);
    act(() => emit(false));
    expect(result.current).toBe(false);
  });

  it('stops listening on unmount', () => {
    const { listeners } = stubMatchMedia(false);
    const { unmount } = renderHook(() => useMediaQuery('(max-width: 10px)'));
    expect(listeners.size).toBe(1);
    unmount();
    expect(listeners.size).toBe(0);
  });
});
