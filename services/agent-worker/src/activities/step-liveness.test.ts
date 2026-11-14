import { describe, expect, it, vi } from 'vitest';
import { base, liveness, textRes, ID } from './step-harness.js';

describe('runAgentStep liveness ping', () => {
  const { SECOND_MS, WINDOW_MS, alive, eventInserts, expectedPings, pings } = liveness;
  liveness.useFakeClock();

  it('pings at start and during a 70 s model call, with only the ids, writing no event', async () => {
    const { h, run } = liveness.startSlowStep(70 * SECOND_MS);
    await vi.advanceTimersByTimeAsync(0);
    expect(alive(h)).toEqual(pings(1));
    await vi.advanceTimersByTimeAsync(WINDOW_MS);
    expect(alive(h)).toEqual(pings(expectedPings(WINDOW_MS)));
    expect(eventInserts(h)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(10 * SECOND_MS);
    expect((await run).kind).toBe('replied');
    expect(eventInserts(h).length).toBeGreaterThan(0);
  });

  it('pings in every 60 s window of a 240 s tool round', async () => {
    const h = liveness.slowToolRound(240 * SECOND_MS);
    const run = h.acts.runAgentStep(base);
    expect((await liveness.pingsPerWindow(h, 4)).every((n) => n > 0)).toBe(true);
    expect((await run).kind).toBe('replied');
  });

  it('sends no ping after the step ends, on success or error', async () => {
    const ok = await liveness.endedStep(textRes('x'));
    const bad = await liveness.endedStep(new Error('model down'));
    const counts = [alive(ok).length, alive(bad).length];
    await vi.advanceTimersByTimeAsync(WINDOW_MS);
    expect([alive(ok).length, alive(bad).length]).toEqual(counts);
    expect(counts.every((n) => n >= 1)).toBe(true);
  });

  it('logs a failed send at warn and still completes the step', async () => {
    const { h, warn } = liveness.notifyFailingStep();
    expect((await h.acts.runAgentStep(base)).kind).toBe('replied');
    const failed = [expect.objectContaining({ taskId: ID }), 'task_alive.send_failed'];
    expect(warn).toHaveBeenCalledWith(...failed);
  });
});
