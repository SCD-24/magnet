import {
  CANCELLED_TEXT,
  FAILURE_CODES,
  STILL_FAILING_TEXT,
  STILL_WORKING_TEXT,
  WAITING_TEXT,
  failureCopy,
  parseFailureCode,
  thinkingLabel,
  type OutcomeKind,
} from './failureCopy';

describe('parseFailureCode', () => {
  it('accepts every known code', () => {
    for (const code of FAILURE_CODES) expect(parseFailureCode(code)).toBe(code);
  });

  it('treats a missing or unrecognised code as unknown', () => {
    for (const value of [undefined, null, '', 'boom', 42, {}]) {
      expect(parseFailureCode(value)).toBe('unknown');
    }
  });
});

describe('failureCopy', () => {
  const kinds: OutcomeKind[] = [...FAILURE_CODES, 'stalled'];
  const expected: Record<OutcomeKind, string> = {
    no_worker: "@atlas couldn't start. The agent service may be down.",
    provider: "The model provider didn't respond.",
    auth: "Magnet couldn't reach the model. Check the API key in Settings.",
    unknown: 'Something went wrong and @atlas stopped.',
    stalled: 'No response from @atlas.',
    output_limit: '@atlas ran out of room before replying.',
  };

  it.each(kinds)('uses the exact final spec sentence for %s', (kind) => {
    const copy = failureCopy(kind, '@atlas');
    expect(copy.message).toBe(expected[kind]);
    expect(copy.message).not.toMatch(/temporal|workflow|activity|exception/i);
  });

  it('offers Settings instead of Retry only for auth', () => {
    for (const kind of kinds) {
      expect(failureCopy(kind, '@atlas').action).toBe(kind === 'auth' ? 'settings' : 'retry');
    }
  });

  it('uses the handle', () => {
    expect(failureCopy('no_worker', '@bolt').message).toContain('@bolt');
    const limit = failureCopy('output_limit', '@dnd');
    expect(limit.message).toContain('@dnd');
    expect(limit.action).toBe('retry');
    expect(thinkingLabel('@bolt')).toBe('@bolt is thinking…');
  });

  it('keeps the fixed strings of the final spec', () => {
    expect(STILL_FAILING_TEXT).toBe('Still failing. Try again later or check service status.');
    expect(STILL_WORKING_TEXT).toBe('Still working…');
    expect(WAITING_TEXT).toBe('Waiting for your approval.');
    expect(CANCELLED_TEXT).toBe('Stopped.');
  });
});
