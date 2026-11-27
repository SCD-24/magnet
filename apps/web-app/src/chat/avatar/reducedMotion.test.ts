type Listener = (event: { matches: boolean }) => void;
type ReducedMotion = typeof import('./reducedMotion');
type FrameClock = typeof import('./frameClock');

/** Fresh modules per test: the media query is cached for the life of the page. */
function load(): ReducedMotion & Pick<FrameClock, 'subscribeFrames'> {
  jest.resetModules();
  const clock = jest.requireActual<FrameClock>('./frameClock');
  const motion = jest.requireActual<ReducedMotion>('./reducedMotion');
  return { ...motion, subscribeFrames: clock.subscribeFrames };
}

function stubMatchMedia(matches: boolean) {
  const listeners = new Set<Listener>();
  const list = {
    matches,
    addEventListener: (_type: string, cb: Listener) => listeners.add(cb),
  };
  window.matchMedia = jest.fn().mockReturnValue(list);
  return {
    emit(next: boolean) {
      list.matches = next;
      listeners.forEach((cb) => cb({ matches: next }));
    },
    listeners,
  };
}

afterEach(() => {
  delete (window as { matchMedia?: unknown }).matchMedia;
  jest.restoreAllMocks();
});

describe('reducedMotion', () => {
  it('is false and subscribable where matchMedia is missing', () => {
    const { prefersReducedMotion, subscribeReducedMotion } = load();
    expect(prefersReducedMotion()).toBe(false);
    expect(() => subscribeReducedMotion(jest.fn())()).not.toThrow();
  });

  it('watches the query once and notifies subscribers until they leave', () => {
    const media = stubMatchMedia(false);
    const { prefersReducedMotion, subscribeReducedMotion } = load();
    const first = jest.fn();
    const second = jest.fn();
    const leave = subscribeReducedMotion(first);
    subscribeReducedMotion(second);
    expect(prefersReducedMotion()).toBe(false);
    media.emit(true);
    expect(prefersReducedMotion()).toBe(true);
    leave();
    media.emit(false);
    expect(first.mock.calls).toEqual([[true]]);
    expect(second.mock.calls).toEqual([[true], [false]]);
    expect(window.matchMedia).toHaveBeenCalledTimes(1);
    expect(window.matchMedia).toHaveBeenCalledWith('(prefers-reduced-motion: reduce)');
    expect(media.listeners.size).toBe(1);
  });

  it('gives parked avatars a frame on a change', () => {
    const media = stubMatchMedia(false);
    const frames: FrameRequestCallback[] = [];
    jest.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => frames.push(cb));
    const { prefersReducedMotion, subscribeFrames } = load();
    prefersReducedMotion();
    const draw = jest.fn(() => false);
    const handle = subscribeFrames({ draw });
    frames.shift()?.(performance.now());
    expect(frames).toHaveLength(0);
    media.emit(true);
    frames.shift()?.(performance.now());
    expect(draw).toHaveBeenCalledTimes(2);
    handle.unsubscribe();
  });
});
