import {
  STALLED_AFTER_MS,
  STILL_WORKING_AFTER_MS,
  phaseDelayMs,
  retryBackoffMs,
} from './useTaskTimers';

const STILL_TO_STALLED_MS = STALLED_AFTER_MS - STILL_WORKING_AFTER_MS;

describe('phaseDelayMs', () => {
  it('waits the still-working delay while thinking, whatever the status', () => {
    expect(phaseDelayMs('thinking')).toBe(STILL_WORKING_AFTER_MS);
    const status = { kind: 'retrying', attempt: 1, maxAttempts: 6, delayMs: 30_000 } as const;
    expect(phaseDelayMs('thinking', status)).toBe(STILL_WORKING_AFTER_MS);
  });

  it('waits the plain stalled delay without a status', () => {
    expect(phaseDelayMs('still')).toBe(STILL_TO_STALLED_MS);
  });

  it('adds the announced retry delay to the stalled delay', () => {
    const status = { kind: 'retrying', attempt: 2, maxAttempts: 6, delayMs: 30_000 } as const;
    expect(phaseDelayMs('still', status)).toBe(STILL_TO_STALLED_MS + 30_000);
  });

  it('adds nothing for a retry without a delay or a slow status', () => {
    const retrying = { kind: 'retrying', attempt: 2, maxAttempts: 6 } as const;
    expect(phaseDelayMs('still', retrying)).toBe(STILL_TO_STALLED_MS);
    expect(phaseDelayMs('still', { kind: 'slow', waitingMs: 180_000 })).toBe(STILL_TO_STALLED_MS);
    expect(retryBackoffMs(retrying)).toBe(0);
  });
});
