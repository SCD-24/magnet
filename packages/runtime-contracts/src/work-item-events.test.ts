import { describe, expect, it } from 'vitest';
import { EVENT_TYPES, INTERNAL_EVENT_TYPES } from './index.js';
import { WORK_ITEM_MAX_RECIPIENTS, workItemTransitionedPayloadSchema } from './work-item-events.js';

const ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const OTHER = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAZ';
const payload = {
  itemId: ID,
  userId: USER,
  rev: 2,
  from: 'open',
  to: 'waiting',
  actorAgentId: AGENT,
  actorTaskId: TASK,
  recipientAgentIds: [OTHER],
  refChanged: false,
  taint: [],
};

describe('work_item.transitioned event type', () => {
  it('is registered as an internal type, so no trigger fires on it', () => {
    expect(EVENT_TYPES.workItemTransitioned).toBe('work_item.transitioned');
    expect(INTERNAL_EVENT_TYPES.has('work_item.transitioned')).toBe(true);
  });
});

describe('work_item.transitioned payload', () => {
  it('accepts the payload, with and without the origin thread and with taint labels', () => {
    expect(workItemTransitionedPayloadSchema.safeParse(payload).success).toBe(true);
    const full = { ...payload, threadId: USER, taint: ['web'], refChanged: true };
    expect(workItemTransitionedPayloadSchema.safeParse(full).success).toBe(true);
    expect(
      workItemTransitionedPayloadSchema.safeParse({ ...payload, recipientAgentIds: [] }).success,
    ).toBe(true);
  });

  it('refuses a key it does not name, such as item text', () => {
    for (const extra of [{ title: 'Fix it' }, { claim: 'x' }, { text: 'x' }]) {
      expect(workItemTransitionedPayloadSchema.safeParse({ ...payload, ...extra }).success).toBe(
        false,
      );
    }
  });

  it('refuses a missing field, a bad id, a bad state and a bad rev', () => {
    for (const key of Object.keys(payload)) {
      const rest: Record<string, unknown> = { ...payload };
      delete rest[key];
      expect(workItemTransitionedPayloadSchema.safeParse(rest).success, key).toBe(false);
    }
    const bad = [
      { itemId: 'nope' },
      { actorAgentId: 'nope' },
      { from: 'closed' },
      { to: 'archived' },
      { rev: 0 },
      { rev: 1.5 },
      { refChanged: 'yes' },
      { taint: [''] },
      { taint: 'web' },
    ];
    for (const change of bad) {
      expect(workItemTransitionedPayloadSchema.safeParse({ ...payload, ...change }).success).toBe(
        false,
      );
    }
  });

  it('allows at most three recipients', () => {
    const ids = [ID, USER, AGENT, OTHER];
    const ok = ids.slice(0, WORK_ITEM_MAX_RECIPIENTS);
    expect(
      workItemTransitionedPayloadSchema.safeParse({ ...payload, recipientAgentIds: ok }).success,
    ).toBe(true);
    expect(
      workItemTransitionedPayloadSchema.safeParse({ ...payload, recipientAgentIds: ids }).success,
    ).toBe(false);
  });
});
