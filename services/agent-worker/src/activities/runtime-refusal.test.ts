import { Code, ConnectError } from '@connectrpc/connect';
import { describe, expect, it } from 'vitest';
import {
  isResultTooLarge,
  isWakeLimit,
  refusalText,
  WAKE_LIMIT_DAILY_HINT,
  WAKE_LIMIT_PENDING_HINT,
} from './runtime-refusal.js';

describe('refusalText hints', () => {
  it.each([
    ['vm_image_outdated', 'restart your computer to update it, then try again'],
    ['computer_unavailable', 'this deployment has no computers, so ~/ paths do not work'],
  ])('explains %s', (reason, hint) => {
    const err = new ConnectError(reason, Code.FailedPrecondition);
    expect(refusalText(err, true)).toBe(`files action refused: ${reason} (${hint})`);
    expect(refusalText(err, false)).toBe(`computer action refused: ${reason} (${hint})`);
  });
});

const USER_CAP =
  "wake_limit_reached: per-user cap: this user's agents already have 10 pending wakes";
const AGENT_CAP = 'wake_limit_reached: per-agent cap: you already have 3 pending wakes';
const DAILY_CAP =
  'wake_limit_reached: per-agent daily cap: you registered 48 wakes in the last 24 hours';

describe('isWakeLimit', () => {
  it.each([USER_CAP, AGENT_CAP, DAILY_CAP])('is true for %s', (message) => {
    const err = new ConnectError(message, Code.ResourceExhausted);
    expect(isWakeLimit(err)).toBe(true);
    expect(isResultTooLarge(err)).toBe(false);
  });

  it('is false for result_too_large, another code and a non-error', () => {
    const tooLarge = new ConnectError('result_too_large', Code.ResourceExhausted);
    expect(isWakeLimit(tooLarge)).toBe(false);
    expect(isWakeLimit(new ConnectError(USER_CAP, Code.FailedPrecondition))).toBe(false);
    expect(isWakeLimit(new ConnectError('quota_exceeded', Code.ResourceExhausted))).toBe(false);
    expect(isWakeLimit(new Error(USER_CAP))).toBe(false);
  });
});

describe('refusalText of a wake limit', () => {
  it('tells the model how to free a slot when a pending cap fired', () => {
    for (const message of [USER_CAP, AGENT_CAP]) {
      const err = new ConnectError(message, Code.ResourceExhausted);
      expect(refusalText(err, false)).toBe(
        'computer action refused: ' + message + ' (' + WAKE_LIMIT_PENDING_HINT + ')',
      );
    }
    expect(WAKE_LIMIT_PENDING_HINT).toContain('list_wakes / cancel_wake your own wakes');
    expect(WAKE_LIMIT_PENDING_HINT).toContain('Pending wakes panel');
  });

  it('does not suggest cancelling when the daily cap fired', () => {
    const err = new ConnectError(DAILY_CAP, Code.ResourceExhausted);
    expect(refusalText(err, false)).toBe(
      'computer action refused: ' + DAILY_CAP + ' (' + WAKE_LIMIT_DAILY_HINT + ')',
    );
  });
});
