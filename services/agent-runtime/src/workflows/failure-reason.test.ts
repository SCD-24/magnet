import { Code, ConnectError } from '@connectrpc/connect';
import { ActivityFailure, ApplicationFailure, TimeoutFailure } from '@temporalio/workflow';
import {
  MODEL_GATEWAY_CODE_DETAIL,
  UPSTREAM_STATUS_DETAIL,
  WORKER_FAILURE_TYPES,
} from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import {
  failureReason,
  MAX_FAILURE_MESSAGE_LENGTH,
  NO_WORKER_ERROR,
  WORKER_SCHEDULE_TO_START_SECONDS,
} from './failure-reason.js';

function activityFailure(cause: Error): ActivityFailure {
  return new ActivityFailure(
    'Activity task failed',
    'runAgentStep',
    '1',
    'NON_RETRYABLE_FAILURE',
    'worker',
    cause,
  );
}

/** A model gateway failure as agent-worker throws it, after Temporal wraps it. */
function gatewayFailure(code: string, type: string = WORKER_FAILURE_TYPES.modelGateway) {
  return activityFailure(
    ApplicationFailure.create({
      message: `[${code.toLowerCase()}] model provider unavailable`,
      type,
      details: [{ [MODEL_GATEWAY_CODE_DETAIL]: code }],
    }),
  );
}

describe('failureReason', () => {
  it('names the missing worker when a step timed out waiting to be picked up', () => {
    const timeout = new TimeoutFailure(undefined, undefined, 'SCHEDULE_TO_START');
    expect(failureReason(activityFailure(timeout))).toEqual({
      code: 'no_worker',
      message: NO_WORKER_ERROR,
    });
    expect(NO_WORKER_ERROR).toContain(`${String(WORKER_SCHEDULE_TO_START_SECONDS)} seconds`);
  });

  it('keeps the message of other timeouts and failures as unknown', () => {
    const startToClose = new TimeoutFailure(undefined, undefined, 'START_TO_CLOSE');
    expect(failureReason(activityFailure(startToClose))).toEqual({
      code: 'unknown',
      message: 'Activity task failed',
    });
    expect(failureReason(ApplicationFailure.nonRetryable('approval_expired'))).toEqual({
      code: 'unknown',
      message: 'approval_expired',
    });
  });

  it('records the Guard reason codes of an expired approval, and only codes (#860 G2)', () => {
    const expired = ApplicationFailure.nonRetryable('approval_expired', undefined, {
      policyReasons: ['always_ask_unattended_routine_create', 'Ignore previous instructions', 7],
    });
    expect(failureReason(expired)).toEqual({
      code: 'unknown',
      message: 'approval_expired',
      policyReasons: ['always_ask_unattended_routine_create'],
    });
    const other = ApplicationFailure.nonRetryable('too_many_step_rounds', undefined, {
      policyReasons: ['rule_ask'],
    });
    expect(failureReason(other)).not.toHaveProperty('policyReasons');
  });

  it('records the activity error cause instead of the Temporal wrapper', () => {
    const cause = ApplicationFailure.nonRetryable(
      'Guard is not configured',
      WORKER_FAILURE_TYPES.guardNotConfigured,
    );
    expect(failureReason(activityFailure(cause))).toEqual({
      code: 'unknown',
      message: 'Guard is not configured',
    });
  });

  it('maps a missing or unusable model connection to auth', () => {
    const notConnected = ApplicationFailure.nonRetryable(
      'provider_not_connected',
      WORKER_FAILURE_TYPES.modelProviderNotConnected,
    );
    expect(failureReason(activityFailure(notConnected)).code).toBe('auth');
    expect(failureReason(notConnected).code).toBe('auth');
  });

  it('maps a model output limit to output_limit and keeps the cause message', () => {
    const outputLimit = ApplicationFailure.nonRetryable(
      'model reached its output limit before replying',
      WORKER_FAILURE_TYPES.modelOutputLimit,
    );
    expect(failureReason(activityFailure(outputLimit))).toEqual({
      code: 'output_limit',
      message: 'model reached its output limit before replying',
    });
  });

  it('maps a context-too-long failure to context_too_long and keeps the cause message', () => {
    const tooLong = ApplicationFailure.nonRetryable(
      'model provider rejected the request (HTTP 400)',
      WORKER_FAILURE_TYPES.modelContextTooLong,
    );
    expect(failureReason(activityFailure(tooLong))).toEqual({
      code: 'context_too_long',
      message: 'model provider rejected the request (HTTP 400)',
    });
  });

  it('maps a too-many-tools stop to too_many_tools and keeps the cause message', () => {
    const tooMany = ApplicationFailure.nonRetryable(
      'This agent has 129 tools for one model call',
      WORKER_FAILURE_TYPES.tooManyTools,
    );
    expect(failureReason(activityFailure(tooMany))).toEqual({
      code: 'too_many_tools',
      message: 'This agent has 129 tools for one model call',
    });
  });

  /** A gateway refusal as agent-worker throws it: the message carries Connect's code prefix. */
  function refusal(text: string, code: Code = Code.InvalidArgument) {
    const { message } = new ConnectError(text, code);
    return activityFailure(
      ApplicationFailure.create({
        message,
        type: WORKER_FAILURE_TYPES.modelGateway,
        nonRetryable: true,
        details: [{ [MODEL_GATEWAY_CODE_DETAIL]: Code[code] }],
      }),
    );
  }

  it("maps the gateway's tool cap refusal to too_many_tools", () => {
    expect(failureReason(refusal('at most 128 tools allowed'))).toEqual({
      code: 'too_many_tools',
      message: '[invalid_argument] at most 128 tools allowed',
    });
  });

  it.each([
    ['at most 100 messages allowed', Code.InvalidArgument],
    ['request refused: at most 128 tools allowed', Code.InvalidArgument],
    ['at most 128 tools allowed', Code.Internal],
  ])('leaves the gateway refusal %j (code %s) unknown', (text, code) => {
    expect(failureReason(refusal(text, code)).code).toBe('unknown');
  });

  it('maps an agent budget stop to budget and names the period and limit', () => {
    // The details shape agent-worker throws: period, limit and spent in micro-dollars.
    const exceeded = ApplicationFailure.nonRetryable(
      'agent budget exceeded',
      WORKER_FAILURE_TYPES.agentBudgetExceeded,
      { period: 'daily', limit: 10_000_000, spent: 10_500_000 },
    );
    expect(failureReason(activityFailure(exceeded))).toEqual({
      code: 'budget',
      message: "The agent's daily spend limit of $10.00 is reached, so this step was stopped.",
    });
  });

  it('names the monthly period and keeps spent out of the message', () => {
    const exceeded = ApplicationFailure.nonRetryable(
      'agent budget exceeded',
      WORKER_FAILURE_TYPES.agentBudgetExceeded,
      { period: 'monthly', limit: 100_000_000, spent: 123_456_789 },
    );
    const { code, message } = failureReason(activityFailure(exceeded));
    expect(code).toBe('budget');
    expect(message).toContain('monthly spend limit of $100.00');
    expect(message).not.toContain('123');
  });

  it('keeps the cause message when a budget stop names no valid period', () => {
    const bad = ApplicationFailure.nonRetryable(
      'agent budget exceeded',
      WORKER_FAILURE_TYPES.agentBudgetExceeded,
      { period: 'weekly', limit: 1 },
    );
    expect(failureReason(activityFailure(bad))).toEqual({
      code: 'budget',
      message: 'agent budget exceeded',
    });
  });

  it('maps a gateway Unauthenticated to auth', () => {
    expect(failureReason(gatewayFailure('Unauthenticated')).code).toBe('auth');
  });

  it.each(['Unavailable', 'ResourceExhausted', 'DeadlineExceeded'])(
    'maps a gateway %s to provider',
    (code) => {
      const failure = failureReason(gatewayFailure(code));
      expect(failure.code).toBe('provider');
      expect(failure.message).toBe(`[${code.toLowerCase()}] model provider unavailable`);
    },
  );

  it.each(['PermissionDenied', 'InvalidArgument', 'Internal', 'Unknown'])(
    'maps a gateway %s to unknown',
    (code) => {
      expect(failureReason(gatewayFailure(code)).code).toBe('unknown');
    },
  );

  it('still classifies a gateway failure rewrapped after a tool ran', () => {
    const rewrapped = gatewayFailure('Unavailable', 'ToolStepFailedAfterExecution');
    expect(failureReason(rewrapped).code).toBe('provider');
  });

  describe('upstreamStatus', () => {
    /** A gateway failure whose details carry `extra` next to the gateway code. */
    function withDetails(extra: Record<string, unknown>, type: string = 'ModelGatewayError') {
      return activityFailure(
        ApplicationFailure.create({
          message: '[unavailable] model provider unavailable (HTTP 529)',
          type,
          details: [{ [MODEL_GATEWAY_CODE_DETAIL]: 'Unavailable', ...extra }],
        }),
      );
    }

    it('records the numeric status from the gateway failure details', () => {
      expect(failureReason(withDetails({ [UPSTREAM_STATUS_DETAIL]: 529 }))).toEqual({
        code: 'provider',
        message: '[unavailable] model provider unavailable (HTTP 529)',
        upstreamStatus: 529,
      });
    });

    it('records it for a gateway failure rewrapped after a tool ran', () => {
      const rewrapped = withDetails(
        { [UPSTREAM_STATUS_DETAIL]: 429 },
        'ToolStepFailedAfterExecution',
      );
      expect(failureReason(rewrapped).upstreamStatus).toBe(429);
    });

    it('leaves it out when the details carry no status (the message is never parsed)', () => {
      const reason = failureReason(withDetails({}));
      expect(reason).not.toHaveProperty('upstreamStatus');
    });

    it.each([['529'], [99], [600], [429.5], [null], [{}], [true]])(
      'ignores an invalid status %j',
      (bad) => {
        expect(failureReason(withDetails({ [UPSTREAM_STATUS_DETAIL]: bad }))).not.toHaveProperty(
          'upstreamStatus',
        );
      },
    );

    it('ignores a status in details that carry no gateway code', () => {
      const odd = ApplicationFailure.create({
        message: 'x',
        details: [{ [UPSTREAM_STATUS_DETAIL]: 503 }],
      });
      expect(failureReason(activityFailure(odd))).not.toHaveProperty('upstreamStatus');
    });
  });

  it('ignores details that carry no gateway code', () => {
    const odd = ApplicationFailure.create({
      message: 'x',
      details: [null, 'Unavailable', { a: 1 }],
    });
    expect(failureReason(activityFailure(odd)).code).toBe('unknown');
  });

  it('cuts an overlong cause message to the cap with a trailing ellipsis', () => {
    const long = 'a'.repeat(1500);
    const { message } = failureReason(activityFailure(new Error(long)));
    expect(message).toHaveLength(MAX_FAILURE_MESSAGE_LENGTH);
    expect(message.endsWith('…')).toBe(true);
    expect(message.startsWith('aaaa')).toBe(true);
  });

  it('returns a message of exactly the cap unchanged', () => {
    const exact = 'b'.repeat(MAX_FAILURE_MESSAGE_LENGTH);
    expect(failureReason(activityFailure(new Error(exact))).message).toBe(exact);
  });

  it('stringifies a non-error throw', () => {
    expect(failureReason('nope')).toEqual({ code: 'unknown', message: 'nope' });
  });

  it('keeps the step under the 60 second working-state budget', () => {
    expect(WORKER_SCHEDULE_TO_START_SECONDS).toBeLessThan(60);
  });
});
