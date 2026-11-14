import { CancelledFailure } from '@temporalio/activity';
import { describe, expect, it } from 'vitest';
import { StepAbandoned, stopIfCancelled } from './cancellation.js';
import type { CancelSource } from './cancellation.js';

const sourceWith = (reason: unknown): CancelSource => ({
  signal: { reason } as unknown as AbortSignal,
  requested: () => true,
});

function thrownBy(source: CancelSource | undefined): unknown {
  try {
    stopIfCancelled(source);
  } catch (error) {
    return error;
  }
  return undefined;
}

describe('stopIfCancelled', () => {
  it('ends the step with a clear message naming the activity cancel reason', () => {
    const error = thrownBy(sourceWith(new CancelledFailure('NOT_FOUND')));
    expect(error).toBeInstanceOf(CancelledFailure);
    expect((error as CancelledFailure).message).toBe('step cancelled (reason: NOT_FOUND)');
    expect((error as CancelledFailure).details).toEqual(['NOT_FOUND']);
  });

  it('throws the plain cancellation when the signal carries no cancellation error', () => {
    const error = thrownBy(sourceWith(undefined));
    expect(error).toBeInstanceOf(CancelledFailure);
    expect((error as CancelledFailure).message).toBe('CANCELLED');
  });

  it('stops an abandoned attempt with StepAbandoned, not the cancellation', () => {
    const abandoned = { ...sourceWith(undefined), requested: () => false, abandoned: () => true };
    expect(thrownBy(abandoned)).toBeInstanceOf(StepAbandoned);
  });

  it('keeps a workflow-requested cancel a cancellation even when also abandoned', () => {
    const both = { ...sourceWith(undefined), abandoned: () => true };
    expect(thrownBy(both)).toBeInstanceOf(CancelledFailure);
  });

  it('does nothing when no cancel was requested', () => {
    expect(thrownBy(undefined)).toBeUndefined();
    expect(thrownBy({ ...sourceWith(undefined), requested: () => false })).toBeUndefined();
  });
});
