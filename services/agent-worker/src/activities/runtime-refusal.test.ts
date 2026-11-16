import { Code, ConnectError } from '@connectrpc/connect';
import { describe, expect, it } from 'vitest';
import { refusalText } from './runtime-refusal.js';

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
