import { act, render } from '@testing-library/react';
import { AgentMark } from '../AgentMark';
import * as reducedMotion from './reducedMotion';
import { alarmRestS } from './marks';

const FRAME_MS = 100;
const FRAMES_PER_PERIOD = 30;

let frames: Map<number, FrameRequestCallback>;
let clock: number;

function step(): void {
  clock += FRAME_MS;
  act(() => void jest.advanceTimersByTime(FRAME_MS));
  const callbacks = [...frames.values()];
  frames.clear();
  act(() => callbacks.forEach((callback) => callback(clock)));
}

function isParkedOnNap(): boolean {
  if (frames.size !== 0) return false;
  if (jest.getTimerCount() === 0) return true;
  if (jest.getTimerCount() !== 1) return false;
  act(() => void jest.advanceTimersByTime(FRAME_MS));
  return frames.size === 0;
}

function stepUntilParked(limit = FRAMES_PER_PERIOD): boolean {
  for (let i = 0; i < limit; i++) {
    step();
    if (isParkedOnNap()) return true;
  }
  return frames.size === 0;
}

beforeEach(() => {
  jest.useFakeTimers({
    doNotFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'],
  });
  frames = new Map();
  clock = performance.now();
  let id = 0;
  jest.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    frames.set(++id, callback);
    return id;
  });
  jest.spyOn(window, 'cancelAnimationFrame').mockImplementation((n) => void frames.delete(n));
  Object.assign(window, {
    IntersectionObserver: class {
      observe = jest.fn();
      disconnect = jest.fn();
    },
  });
});

afterEach(() => {
  delete (window as { IntersectionObserver?: unknown }).IntersectionObserver;
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('alarmRestS', () => {
  it('is 0 while the alarm plays and counts down to the next one after it', () => {
    expect(alarmRestS(0)).toBe(0);
    expect(alarmRestS(0.5)).toBe(0);
    const rest = alarmRestS(1);
    expect(rest).toBeGreaterThan(1.5);
    expect(rest).toBeLessThan(2);
    expect(alarmRestS(1 + rest - 0.01)).toBeGreaterThan(0);
    expect(alarmRestS(1 + rest + 0.01)).toBe(0);
  });
});

describe('a blocked mark between alarms', () => {
  it('parks once its change has eased in and the alarm is over, and wakes for the next alarm', () => {
    render(<AgentMark variant="dev" state="blocked" seedKey="a" />);
    expect(stepUntilParked()).toBe(true);
    expect(jest.getTimerCount()).toBe(1);
    act(() => void jest.advanceTimersByTime(3000));
    expect(frames.size).toBe(1);
    expect(stepUntilParked()).toBe(true);
  });

  it('draws the alarm, so it keeps asking for frames while it plays', () => {
    render(<AgentMark variant="dev" state="blocked" seedKey="a" />);
    step();
    step();
    expect(frames.size + jest.getTimerCount()).toBeGreaterThan(0);
  });

  it('leaves no timer behind when it unmounts or changes state', () => {
    const { rerender, unmount } = render(<AgentMark variant="dev" state="blocked" seedKey="a" />);
    stepUntilParked();
    expect(jest.getTimerCount()).toBe(1);
    rerender(<AgentMark variant="dev" state="working" seedKey="a" />);
    expect(jest.getTimerCount()).toBe(0);
    expect(frames.size).toBeGreaterThan(0);
    rerender(<AgentMark variant="dev" state="blocked" seedKey="a" />);
    stepUntilParked();
    unmount();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('is not parked for good: other states keep drawing across frames', () => {
    render(<AgentMark variant="dev" state="working" seedKey="a" />);
    for (let i = 0; i < FRAMES_PER_PERIOD; i++) step();
    expect(frames.size + jest.getTimerCount()).toBe(1);
  });

  it('sets no timer under reduced motion, where the mark draws once and parks', () => {
    jest.spyOn(reducedMotion, 'prefersReducedMotion').mockReturnValue(true);
    render(<AgentMark variant="dev" state="blocked" seedKey="a" />);
    expect(stepUntilParked()).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  });
});
