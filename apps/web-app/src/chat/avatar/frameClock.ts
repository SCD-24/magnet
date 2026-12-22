// Adapted from Open Bot Avatar (MIT, (c) 2026 Dominik Scholz), packages/core/src/dom/clock.ts at e10afe49.

export interface FrameSubscriber {
  measure?: () => void;
  draw: (time: number) => boolean | number;
}

export interface FrameHandle {
  request: (immediate?: boolean) => void;
  unsubscribe: () => void;
}

const MS_PER_SECOND = 1000;
const DUE_TOLERANCE_SECONDS = 0.0015;
const SLEEP_THRESHOLD_MS = 20;

const active = new Set<FrameSubscriber>();
const parked = new Set<FrameSubscriber>();
const requested = new Set<FrameSubscriber>();
const due = new WeakMap<FrameSubscriber, number>();
const startedAt = performance.now();
let frame = 0;
let delayTimer: number | undefined;
let pageEventsBound = false;
let windowFocused = typeof document === 'undefined' ? true : document.hasFocus();

export function isWindowFocused(): boolean {
  return windowFocused;
}

function clearDelay(): void {
  if (delayTimer === undefined) return;
  window.clearTimeout(delayTimer);
  delayTimer = undefined;
}

function nextWaitMs(nowSeconds: number): number {
  let earliest = Number.POSITIVE_INFINITY;
  for (const subscriber of active) {
    const at = due.get(subscriber);
    if (at === undefined) return 0;
    if (at < earliest) earliest = at;
  }
  if (!Number.isFinite(earliest)) return 0;
  return Math.max(0, (earliest - nowSeconds) * MS_PER_SECOND);
}

function scheduleRaf(): void {
  if (!frame && active.size > 0 && !document.hidden) frame = requestAnimationFrame(tick);
}

function wake(nowSeconds?: number): void {
  if (frame || delayTimer !== undefined || active.size === 0 || document.hidden) return;
  const current = nowSeconds ?? (performance.now() - startedAt) / MS_PER_SECOND;
  const waitMs = nextWaitMs(current);
  if (waitMs >= SLEEP_THRESHOLD_MS) {
    delayTimer = window.setTimeout(() => {
      delayTimer = undefined;
      scheduleRaf();
    }, waitMs);
    return;
  }
  scheduleRaf();
}

function sleep(): void {
  clearDelay();
  if (frame) cancelAnimationFrame(frame);
  frame = 0;
}

function isDue(subscriber: FrameSubscriber, time: number): boolean {
  const at = due.get(subscriber);
  return at === undefined || at - time <= DUE_TOLERANCE_SECONDS;
}

function nextSlot(time: number, interval: number): number {
  const slot = (Math.floor((time + DUE_TOLERANCE_SECONDS) / interval) + 1) * interval;
  return slot > time + DUE_TOLERANCE_SECONDS ? slot : time + interval;
}

function drawOne(subscriber: FrameSubscriber, time: number): void {
  const next = subscriber.draw(time);
  if (typeof next === 'number') {
    due.set(subscriber, nextSlot(time, next));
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
  wake(time);
}

function onVisibilityChange(): void {
  if (document.hidden) sleep();
  else wake();
}

function onFocusChange(focused: boolean): void {
  if (windowFocused === focused) return;
  windowFocused = focused;
  if (!focused || active.size === 0) return;
  clearDelay();
  for (const subscriber of active) due.delete(subscriber);
  wake();
}

function bindPageEvents(): void {
  if (pageEventsBound) return;
  pageEventsBound = true;
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('focus', () => onFocusChange(true));
  window.addEventListener('blur', () => onFocusChange(false));
  let pixelRatio = window.devicePixelRatio;
  window.addEventListener('resize', () => {
    if (pixelRatio === window.devicePixelRatio) return;
    pixelRatio = window.devicePixelRatio;
    requestFrame();
  });
}

function request(subscriber: FrameSubscriber, immediate = false): void {
  const unparked = parked.delete(subscriber);
  if (unparked) active.add(subscriber);
  if (!active.has(subscriber)) return;
  requested.add(subscriber);
  if (immediate) due.delete(subscriber);
  if (unparked || immediate) clearDelay();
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
  clearDelay();
  wake();
  return {
    request: (immediate?: boolean) => request(subscriber, immediate),
    unsubscribe: () => unsubscribe(subscriber),
  };
}

export function requestFrame(): void {
  for (const subscriber of [...parked, ...active]) request(subscriber);
}
