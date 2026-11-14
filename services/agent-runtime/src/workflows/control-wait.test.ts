import { CONTROL_WAIT_MS, CONTROL_WAIT_TOTAL_MS } from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import { parksControlCall, sliceVerdict, waitControlSlices } from './control-wait.js';
import type { ControlHolder, ControlWaiter } from './control-wait.js';

const USER: ControlHolder = { holder: 'user' };
const AGENT: ControlHolder = { holder: 'agent' };
const NO_CLIENT: ControlHolder = { holder: 'unknown', clientAbsent: true };
const FAILED_READ: ControlHolder = { holder: 'unknown', clientAbsent: false };
const SLICES = CONTROL_WAIT_TOTAL_MS / CONTROL_WAIT_MS;

/** A waiter whose slices end as `signals` says (false: timed out), counting them. */
function waiter(signals: boolean[]): ControlWaiter & { slices: number } {
  const w = {
    slices: 0,
    reset: () => undefined,
    waitForRelease: () => {
      w.slices += 1;
      return Promise.resolve(signals[w.slices - 1] ?? false);
    },
  };
  return w;
}

/** A lock reader answering `answers` in order, repeating the last. */
function reader(answers: ControlHolder[]) {
  let i = 0;
  return () => Promise.resolve(answers[Math.min(i++, answers.length - 1)] ?? NO_CLIENT);
}

describe('sliceVerdict', () => {
  it('decides from the holder and the time waited', () => {
    expect(sliceVerdict(AGENT, CONTROL_WAIT_MS)).toBe('released');
    expect(sliceVerdict(NO_CLIENT, CONTROL_WAIT_MS)).toBe('held');
    expect(sliceVerdict(USER, CONTROL_WAIT_MS)).toBe('again');
    expect(sliceVerdict(FAILED_READ, CONTROL_WAIT_MS)).toBe('again');
    expect(sliceVerdict(USER, CONTROL_WAIT_TOTAL_MS)).toBe('held');
    expect(sliceVerdict(FAILED_READ, CONTROL_WAIT_TOTAL_MS)).toBe('held');
  });
});

describe('waitControlSlices', () => {
  const RELEASED = { ended: 'released', waited: true };
  const HELD = { ended: 'held', waited: true };

  it('ends released without waiting when the lock is already back with the agent', async () => {
    const w = waiter([]);
    expect(await waitControlSlices(w, reader([AGENT]))).toEqual({
      ended: 'released',
      waited: false,
    });
    expect(w.slices).toBe(0);
  });

  it('forgets an earlier hand-back before the entry read', async () => {
    let flag = true;
    const w = {
      slices: 0,
      reset: () => {
        flag = false;
      },
      waitForRelease: () => {
        w.slices += 1;
        return Promise.resolve(flag);
      },
    };
    expect(await waitControlSlices(w, reader([USER]))).toEqual(HELD);
    expect(w.slices).toBe(SLICES);
  });

  it('ends released on the hand-back signal, having waited', async () => {
    const w = waiter([false, true]);
    expect(await waitControlSlices(w, reader([USER]))).toEqual(RELEASED);
    expect(w.slices).toBe(2);
  });

  it('re-arms while the user holds control and ends held at the total wait', async () => {
    const w = waiter([]);
    expect(await waitControlSlices(w, reader([USER]))).toEqual(HELD);
    expect(w.slices).toBe(SLICES);
  });

  it('ends released after a slice once the lock is back with the agent', async () => {
    const w = waiter([]);
    expect(await waitControlSlices(w, reader([USER, AGENT]))).toEqual(RELEASED);
    expect(w.slices).toBe(1);
  });

  it('ends held after one slice without a computer-runtime client', async () => {
    const w = waiter([]);
    expect(await waitControlSlices(w, reader([NO_CLIENT]))).toEqual(HELD);
    expect(w.slices).toBe(1);
  });

  it('treats a failed read as still held and re-arms', async () => {
    const w = waiter([]);
    const read = reader([FAILED_READ, FAILED_READ, AGENT]);
    expect(await waitControlSlices(w, read)).toEqual(RELEASED);
    expect(w.slices).toBe(2);
  });
});

describe('parksControlCall', () => {
  it('is true only when a pending call waits for control', () => {
    const call = { toolUseId: 'T', modelName: 'm', input: {}, requestId: 'R' };
    expect(parksControlCall({ messages: [], pending: [call] })).toBe(false);
    expect(parksControlCall({ messages: [], pending: [{ ...call, awaitControl: true }] })).toBe(
      true,
    );
  });
});
