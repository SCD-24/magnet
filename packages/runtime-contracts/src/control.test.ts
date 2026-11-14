import { describe, expect, it } from 'vitest';
import {
  CONTROL_HELD_CLASS,
  CONTROL_RETURNED_TEXT,
  CONTROL_STILL_HELD_TEXT,
  isControlHeldOutcome,
} from './control.js';
import { stepStateSchema } from './step-state.js';
import { toolOutcomePayloadSchema } from './tool-outcome.js';

const ULID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';

describe('control held outcome', () => {
  it('has the not_run:control_held class and fits the errorClass limit', () => {
    expect(CONTROL_HELD_CLASS).toBe('not_run:control_held');
    const payload = {
      taskId: ULID,
      agentId: ULID,
      toolRef: 'computer@1',
      action: 'click',
      requestId: ULID,
      callShape: { tool: 'computer@1', names: [] },
      status: 'blocked',
      errorClass: CONTROL_HELD_CLASS,
      taint: [],
    };
    expect(toolOutcomePayloadSchema.safeParse(payload).success).toBe(true);
  });

  it('detects the class whatever the status', () => {
    const blocked = { status: 'blocked', errorClass: CONTROL_HELD_CLASS };
    const errored = { status: 'error', errorClass: CONTROL_HELD_CLASS };
    expect(isControlHeldOutcome(blocked)).toBe(true);
    expect(isControlHeldOutcome(errored)).toBe(true);
    expect(isControlHeldOutcome({ errorClass: 'not_run:refused' })).toBe(false);
    expect(isControlHeldOutcome({ errorClass: 'timeout' })).toBe(false);
    expect(isControlHeldOutcome({})).toBe(false);
  });

  it('pins the tool result texts', () => {
    expect(CONTROL_RETURNED_TEXT).toBe(
      'Not run: the user took control of the desktop before this action ran. Control is back with you. The user may have changed the screen, so take a screenshot and re-check before you continue. Do not assume your last action happened.',
    );
    expect(CONTROL_STILL_HELD_TEXT).toBe(
      'Not run: the user still has control of the desktop. Do not retry computer actions now. Finish what you can without the computer and say that the rest waits for the user to hand back control.',
    );
  });
});

describe('step state controlWait', () => {
  const state = { messages: [], pending: [] };

  it('parses without controlWait and keeps it when set', () => {
    expect(stepStateSchema.parse(state)).toEqual(state);
    expect(stepStateSchema.parse({ ...state, controlWait: 'held' }).controlWait).toBe('held');
    expect(stepStateSchema.safeParse({ ...state, controlWait: 'gone' }).success).toBe(false);
  });
});
