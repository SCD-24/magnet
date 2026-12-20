// Adapted from Open Bot Avatar (MIT, (c) 2026 Dominik Scholz), packages/core/src/dom/clock.ts at e10afe49.

export interface FrameSubscriber {
  measure?: () => void;
  draw: (time: number) => boolean | number;
}

export interface FrameHandle {
  request: () => void;
  unsubscribe: () => void;
}

const MS_PER_SECOND = 1000;
const DUE_TOLERANCE_SECONDS = 0.0015;

const active = new Set<FrameSubscriber>();
const parked = new Set<FrameSubscriber>();
const requested = new Set<FrameSubscriber>();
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
    const carried = (previous ?? time) + next;
    due.set(subscriber, carried > time + DUE_TOLERANCE_SECONDS ? carried : time + next);
    return;
  }
  due.delete(subscriber);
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

export function subscribeFrames(subscriber: FrameSubscriber): FrameHandle {
  bindPageEvents();
  active.add(subscriber);
  wake();
  return {
    request: () => request(subscriber),
    unsubscribe: () => unsubscribe(subscriber),
  };
}

export function requestFrame(): void {
  for (const subscriber of [...parked, ...active]) request(subscriber);
}
