import type { FrameHandle, FrameSubscriber } from './frameClock';

type FrameClock = typeof import('./frameClock');

const FRAME_MS = 16;

let clock: FrameClock;
let queue: Map<number, FrameRequestCallback>;
let handles: FrameHandle[];
let nextId: number;
let hidden: boolean;
let raf: jest.SpyInstance;

function step(ms = FRAME_MS): void {
  jest.advanceTimersByTime(ms);
  const callbacks = [...queue.values()];
  queue.clear();
  callbacks.forEach((callback) => callback(performance.now()));
}

function setHidden(next: boolean): void {
  hidden = next;
  document.dispatchEvent(new Event('visibilitychange'));
}

function join(draw: FrameSubscriber['draw'] = () => true, measure?: () => void) {
  const subscriber = { draw: jest.fn(draw), measure: jest.fn(measure) };
  const handle = clock.subscribeFrames(subscriber);
  handles.push(handle);
  return { ...subscriber, ...handle };
}

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
  jest.resetModules();
  clock = jest.requireActual<FrameClock>('./frameClock');
  queue = new Map();
  handles = [];
  nextId = 0;
  hidden = false;
  raf = jest.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    queue.set(++nextId, callback);
    return nextId;
  });
  jest.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => void queue.delete(id));
  jest.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
});

afterEach(() => {
  handles.forEach((handle) => handle.unsubscribe());
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('frameClock', () => {
  it('requests one animation frame per frame however many subscribe', () => {
    const all = [join(), join(), join()];
    expect(raf).toHaveBeenCalledTimes(1);
    step();
    expect(raf).toHaveBeenCalledTimes(2);
    expect(queue.size).toBe(1);
    all.forEach((subscriber) => expect(subscriber.draw).toHaveBeenCalledTimes(1));
  });

  it('runs every measure before any draw and passes seconds', () => {
    const log: string[] = [];
    const times: number[] = [];
    for (const name of ['a', 'b']) {
      join(
        (time) => {
          times.push(time);
          return log.push(`draw ${name}`) > 0;
        },
        () => void log.push(`measure ${name}`),
      );
    }
    step();
    step(500);
    expect(log.slice(0, 4)).toEqual(['measure a', 'measure b', 'draw a', 'draw b']);
    expect(times[2]! - times[0]!).toBeCloseTo(0.5);
  });

  it('skips a parked subscriber until request()', () => {
    const still = join(() => false);
    const busy = join();
    step();
    step();
    expect(still.draw).toHaveBeenCalledTimes(1);
    expect(still.measure).toHaveBeenCalledTimes(1);
    expect(busy.draw).toHaveBeenCalledTimes(2);
    still.request();
    step();
    step();
    expect(still.draw).toHaveBeenCalledTimes(2);
  });

  it('sleeps once all park and wakes on request or requestFrame', () => {
    const first = join(() => false);
    const second = join(() => false);
    step();
    expect(queue.size).toBe(0);
    first.request();
    expect(queue.size).toBe(1);
    step();
    expect(queue.size).toBe(0);
    clock.requestFrame();
    step();
    expect(first.draw).toHaveBeenCalledTimes(3);
    expect(second.draw).toHaveBeenCalledTimes(2);
  });

  it('keeps a subscriber that is requested during the tick it returns false in', () => {
    const self: ReturnType<typeof join> = join(() => {
      if (self.draw.mock.calls.length === 1) self.request();
      return false;
    });
    step();
    step();
    step();
    expect(self.draw).toHaveBeenCalledTimes(2);
  });

  it('sleeps without rAF while a returned delay runs, and wakes once due', () => {
    const slow = join(() => 0.1);
    step();
    expect(queue.size).toBe(0);
    slow.request();
    step(50);
    expect(slow.draw).toHaveBeenCalledTimes(1);
    expect(slow.measure).toHaveBeenCalledTimes(1);
    step(60);
    expect(slow.draw).toHaveBeenCalledTimes(2);
  });

  it('does not draw a delayed subscriber before it is due while another one draws every frame', () => {
    const busy = join();
    const slow = join(() => 0.1);
    for (let frame = 0; frame < 6; frame += 1) step();
    expect(busy.draw).toHaveBeenCalledTimes(6);
    expect(slow.draw).toHaveBeenCalledTimes(1);
    step();
    expect(slow.draw).toHaveBeenCalledTimes(2);
  });

  it('draws staggered delayed subscribers together on the next multiple of their interval', () => {
    const first = join(() => 0.1);
    step(10);
    const second = join(() => 0.1);
    step(20);
    expect(second.draw).toHaveBeenCalledTimes(1);
    const drawsBefore = first.draw.mock.calls.length;
    step(70);
    expect(first.draw).toHaveBeenCalledTimes(drawsBefore + 1);
    expect(second.draw).toHaveBeenCalledTimes(2);
  });

  it('phase-aligns staggered delayed subscribers onto one shared frame', () => {
    const first = join(() => 0.1);
    step(10);
    const second = join(() => 0.1);
    step(20);
    const drawsBefore = [first.draw.mock.calls.length, second.draw.mock.calls.length];
    step(100);
    expect(first.draw.mock.calls.length).toBe(drawsBefore[0]! + 1);
    expect(second.draw.mock.calls.length).toBe(drawsBefore[1]! + 1);
  });

  it('stops while the document is hidden and resumes without un-parking', () => {
    const busy = join();
    const still = join(() => false);
    step();
    setHidden(true);
    expect(queue.size).toBe(0);
    busy.request();
    expect(queue.size).toBe(0);
    setHidden(false);
    step();
    expect(busy.draw).toHaveBeenCalledTimes(2);
    expect(still.draw).toHaveBeenCalledTimes(1);
  });

  it('cancels the frame when the last subscriber leaves and ignores later requests', () => {
    const only = join();
    only.unsubscribe();
    expect(queue.size).toBe(0);
    only.request();
    expect(queue.size).toBe(0);
  });

  it('does not call a subscriber removed earlier in the same tick', () => {
    join(undefined, () => second.unsubscribe());
    const second = join();
    step();
    expect(second.measure).not.toHaveBeenCalled();
    expect(second.draw).not.toHaveBeenCalled();
  });

  it('un-parks on a resize only when the pixel ratio changed', () => {
    join(() => false);
    step();
    window.dispatchEvent(new Event('resize'));
    expect(queue.size).toBe(0);
    jest.replaceProperty(window, 'devicePixelRatio', window.devicePixelRatio + 1);
    window.dispatchEvent(new Event('resize'));
    expect(queue.size).toBe(1);
  });
});
