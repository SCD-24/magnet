// Adapted from Open Bot Avatar (MIT, (c) 2026 Dominik Scholz), packages/core/src/dom/clock.ts at e10afe49.

/**
 * One shared animation loop for every live avatar on the page.
 *
 * Subscribers measure first and draw second, so layout reads never interleave with DOM writes. The
 * loop sleeps once every subscriber is parked, and stops while the document is hidden.
 */

/** One participant in the shared loop. */
export interface FrameSubscriber {
  /** Layout reads for this frame; every due subscriber measures before any of them draws. */
  measure?: () => void;
  /**
   * Draws one frame; `time` is the animation clock in seconds. Return true for the next frame, a
   * number of seconds to skip (neither measured nor drawn until then), or false to park until
   * requested again.
   */
  draw: (time: number) => boolean | number;
}

/** A subscriber's controls over its place in the loop. */
export interface FrameHandle {
  /** Un-parks the subscriber after an input changed. A pending skip still runs out first. */
  request: () => void;
  /** Leaves the loop for good; later requests do nothing. */
  unsubscribe: () => void;
}

const MS_PER_SECOND = 1000;
/** Tolerance (s) for VSync jitter so 60 Hz / 120 Hz don't slip by a frame while 144 Hz stays <= 60 fps. */
const DUE_TOLERANCE_SECONDS = 0.0015;

const active = new Set<FrameSubscriber>();
const parked = new Set<FrameSubscriber>();
/** Subscribers requested since the current tick began; they must not park in it. */
const requested = new Set<FrameSubscriber>();
/** Animation time before which a subscriber that asked to wait is skipped. */
const due = new WeakMap<FrameSubscriber, number>();
const startedAt = performance.now();
let frame = 0;
let pageEventsBound = false;

function wake(): void {
  if (!frame && active.size > 0 && !document.hidden) frame = requestAnimationFrame(tick);
}

function sleep(): void {
  if (frame) cancelAnimationFrame(frame);
  frame = 0;
}

function isDue(subscriber: FrameSubscriber, time: number): boolean {
  const at = due.get(subscriber);
  return at === undefined || at - time <= DUE_TOLERANCE_SECONDS;
}

function drawOne(subscriber: FrameSubscriber, time: number): void {
  const previous = due.get(subscriber);
  const next = subscriber.draw(time);
  if (typeof next === 'number') {
    // Carry the deadline forward so jitter does not accumulate and 144 Hz stays at 60 fps.
    const carried = (previous ?? time) + next;
    due.set(subscriber, carried > time + DUE_TOLERANCE_SECONDS ? carried : time + next);
    return;
  }
  due.delete(subscriber);
  // A request made during this tick is a newer invalidation than the "false" just returned.
  if (next === false && !requested.has(subscriber) && active.delete(subscriber)) {
    parked.add(subscriber);
  }
}

function tick(now: number): void {
  frame = 0;
  if (document.hidden) return;
  const time = (now - startedAt) / MS_PER_SECOND;
  requested.clear();
  const ready = [...active].filter((subscriber) => isDue(subscriber, time));
  // `active` is re-checked in both passes: a callback may unsubscribe a later subscriber.
  for (const subscriber of ready) {
    if (active.has(subscriber)) subscriber.measure?.();
  }
  for (const subscriber of ready) {
    if (active.has(subscriber)) drawOne(subscriber, time);
  }
  wake();
}

function onVisibilityChange(): void {
  if (document.hidden) sleep();
  else wake();
}

function bindPageEvents(): void {
  if (pageEventsBound) return;
  pageEventsBound = true;
  document.addEventListener('visibilitychange', onVisibilityChange);
  // Moving a window between displays can change canvas resolution without resizing its host.
  let pixelRatio = window.devicePixelRatio;
  window.addEventListener('resize', () => {
    if (pixelRatio === window.devicePixelRatio) return;
    pixelRatio = window.devicePixelRatio;
    requestFrame();
  });
}

function request(subscriber: FrameSubscriber): void {
  if (parked.delete(subscriber)) active.add(subscriber);
  if (!active.has(subscriber)) return;
  requested.add(subscriber);
  wake();
}

function unsubscribe(subscriber: FrameSubscriber): void {
  active.delete(subscriber);
  parked.delete(subscriber);
  if (active.size === 0) sleep();
}

/**
 * Joins the shared loop; the subscriber is drawn from the next frame on.
 * @param subscriber - its measure and draw callbacks.
 * @returns the handle that un-parks or removes it.
 */
export function subscribeFrames(subscriber: FrameSubscriber): FrameHandle {
  bindPageEvents();
  active.add(subscriber);
  wake();
  return {
    request: () => request(subscriber),
    unsubscribe: () => unsubscribe(subscriber),
  };
}

/** Un-parks every subscriber, for page-wide changes such as the motion preference. */
export function requestFrame(): void {
  for (const subscriber of [...parked, ...active]) request(subscriber);
}
