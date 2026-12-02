import {
  FAILURE_CODES,
  failureCardClass,
  failureCopy,
  parseFailureCode,
  parseFailureFacts,
  parseUpstreamStatus,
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

describe('parseUpstreamStatus', () => {
  it('reads the status the gateway ends its message with', () => {
    expect(parseUpstreamStatus({ error: 'model provider rate limited (HTTP 429)' })).toBe(429);
    expect(parseUpstreamStatus({ error: 'model provider unavailable (HTTP 529) ' })).toBe(529);
  });

  it('prefers a numeric upstreamStatus field', () => {
    expect(parseUpstreamStatus({ upstreamStatus: 503, error: 'x (HTTP 429)' })).toBe(503);
  });

  it('returns nothing for no status, a status mid-text, or an out-of-range number', () => {
    const none = [
      {},
      { error: 'model provider unavailable (no HTTP status)' },
      { error: '(HTTP 429) then more text' },
      { error: 'boom (HTTP 999)' },
      { error: 'boom (HTTP 99)' },
      { error: 42 },
      { upstreamStatus: '503' },
      { upstreamStatus: 12.5 },
    ];
    for (const payload of none) expect(parseUpstreamStatus(payload)).toBeUndefined();
  });
});

describe('parseFailureFacts', () => {
  it('reads the recorded message and status', () => {
    expect(parseFailureFacts({ error: 'x (HTTP 429)' })).toEqual({
      message: 'x (HTTP 429)',
      upstreamStatus: 429,
    });
  });

  it('keeps no message for a missing, empty or non-text error', () => {
    for (const error of [undefined, '', 42, {}]) {
      expect(parseFailureFacts({ error }).message).toBeUndefined();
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
    no_active_version: '@atlas has no active version, so it did not get your message.',
    budget: 'This agent reached its spending limit.',
    context_too_long: 'This chat is too long for the model.',
    too_many_tools: '@atlas has too many tools switched on, so it could not answer.',
  };

  it.each(kinds)('uses the exact final spec sentence for %s', (kind) => {
    const copy = failureCopy(kind, '@atlas');
    expect(copy.message).toBe(expected[kind]);
    expect(copy.message).not.toMatch(/temporal|workflow|activity|exception/i);
  });

  it('offers Settings instead of Retry only for auth, the budget link for budget, and no Retry when a resend would fail again', () => {
    const special: Partial<Record<OutcomeKind, string>> = {
      auth: 'settings',
      budget: 'agent-budget',
      context_too_long: 'none',
      too_many_tools: 'none',
    };
    for (const kind of kinds) {
      expect(failureCopy(kind, '@atlas').action).toBe(special[kind] ?? 'retry');
    }
  });

  it('names the period and limit of a budget stop from the recorded message', () => {
    const message =
      "The agent's monthly spend limit of $12.50 is reached, so this step was stopped.";
    expect(failureCopy('budget', '@atlas', { message }).hint).toContain('monthly limit of $12.50');
    expect(
      failureCopy('budget', '@atlas', { message: 'daily spend limit of $0.0500' }).hint,
    ).toContain('daily limit of $0.0500');
  });

  it('does not invent a period when the budget message names none', () => {
    for (const facts of [{}, { message: 'boom' }, { message: 'weekly spend limit of $1.00' }]) {
      expect(failureCopy('budget', '@atlas', facts).hint).not.toMatch(/daily|monthly|weekly|\$/);
    }
  });

  it('says the provider rate limits only for status 429', () => {
    const rate = 'The model provider is rate limiting this account or its usage limit is reached.';
    expect(failureCopy('provider', '@atlas', { upstreamStatus: 429 }).message).toBe(rate);
    for (const upstreamStatus of [undefined, 500, 503, 529]) {
      expect(failureCopy('provider', '@atlas', { upstreamStatus }).message).toBe(
        "The model provider didn't respond.",
      );
    }
    expect(failureCopy('unknown', '@atlas', { upstreamStatus: 429 }).message).toBe(
      'Something went wrong and @atlas stopped.',
    );
  });

  it('explains a too_many_tools stop and points at the agent details, not a resend', () => {
    expect(failureCopy('too_many_tools', '@atlas')).toEqual({
      message: '@atlas has too many tools switched on, so it could not answer.',
      hint: 'Turn off tools it does not need, or remove a setup, in the agent details. Until you do, asking again fails the same way.',
      action: 'none',
    });
  });

  it.each(['Agent', 'The agent'])(
    'says This agent for too_many_tools when the handle is %s',
    (handle) => {
      expect(failureCopy('too_many_tools', handle).message).toMatch(
        /^This agent has too many tools/,
      );
    },
  );

  it('never builds the too_many_tools words from the recorded message', () => {
    const message = 'This agent has 130 tools for one model call; the limit is 128.';
    const copy = failureCopy('too_many_tools', '@atlas', { message });
    expect(copy).toEqual(failureCopy('too_many_tools', '@atlas'));
    expect(JSON.stringify(copy)).not.toContain('130');
  });

  it('gives the warning edge only to the failures caused by the agent setup', () => {
    const setup: OutcomeKind[] = ['no_active_version', 'too_many_tools'];
    for (const kind of kinds) {
      expect(failureCardClass(kind)).toBe(
        setup.includes(kind) ? 'failure-card failure-card-config' : 'failure-card',
      );
    }
  });

  it('uses the handle', () => {
    expect(failureCopy('no_worker', '@bolt').message).toContain('@bolt');
    const limit = failureCopy('output_limit', '@dnd');
    expect(limit.message).toContain('@dnd');
    expect(limit.action).toBe('retry');
    expect(thinkingLabel('@bolt')).toBe('@bolt is thinking…');
  });
});
