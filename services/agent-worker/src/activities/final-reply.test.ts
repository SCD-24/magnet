import { describe, expect, it } from 'vitest';
import { ApplicationFailure } from '@temporalio/activity';
import { CUT_OFF_NOTICE, finalText } from './final-reply.js';
import { textRes } from './step-harness.js';

const cut = (text: string) => ({ ...textRes(text), stopReason: 'max_tokens' });

describe('finalText', () => {
  it.each(['', '  \n '])('throws non-retryable on empty %j at the limit', (text) => {
    let err: unknown;
    try {
      finalText(cut(text));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect(err).toMatchObject({ type: 'ModelOutputLimit', nonRetryable: true });
  });

  it('appends the notice to a partial reply', () => {
    expect(finalText(cut('half'))).toBe(`half\n\n${CUT_OFF_NOTICE}`);
  });

  it('passes an ended turn through', () => {
    expect(finalText(textRes('done'))).toBe('done');
    expect(finalText(textRes(''))).toBe('');
  });
});
