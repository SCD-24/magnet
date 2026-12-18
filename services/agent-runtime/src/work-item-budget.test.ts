import { decodeTime } from 'ulid';
import { describe, expect, it } from 'vitest';
import { wakeBudgetDecision, windowStartId } from './work-item-budget.js';

const LIMITS = { maxWakesPerItem: 12, maxWakesPerRecipient: 6 };
const HOUR_MS = 3_600_000;

describe('wakeBudgetDecision', () => {
  it('allows a wake below both caps', () => {
    expect(wakeBudgetDecision({ item: 11, recipient: 5 }, LIMITS).allowed).toBe(true);
    expect(wakeBudgetDecision({ item: 0, recipient: 0 }, LIMITS).allowed).toBe(true);
  });

  it('stops the wake that would be the 13th on an item', () => {
    expect(wakeBudgetDecision({ item: 12, recipient: 0 }, LIMITS)).toEqual({
      allowed: false,
      scope: 'item',
      counts: { item: 12, recipient: 0 },
    });
  });

  it('stops the wake that would be the 7th for a recipient', () => {
    expect(wakeBudgetDecision({ item: 3, recipient: 6 }, LIMITS)).toEqual({
      allowed: false,
      scope: 'recipient',
      counts: { item: 3, recipient: 6 },
    });
  });

  it('names the item cap when both are reached', () => {
    const decision = wakeBudgetDecision({ item: 12, recipient: 6 }, LIMITS);
    expect(decision.allowed === false && decision.scope).toBe('item');
  });

  it('follows the configured caps', () => {
    const tight = { maxWakesPerItem: 2, maxWakesPerRecipient: 1 };
    expect(wakeBudgetDecision({ item: 1, recipient: 1 }, tight).allowed).toBe(false);
    expect(wakeBudgetDecision({ item: 1, recipient: 0 }, tight).allowed).toBe(true);
  });

  it('allows any count when both caps are 0 (no cap)', () => {
    const off = { maxWakesPerItem: 0, maxWakesPerRecipient: 0 };
    expect(wakeBudgetDecision({ item: 0, recipient: 0 }, off).allowed).toBe(true);
    expect(wakeBudgetDecision({ item: 1_000, recipient: 1_000 }, off)).toEqual({
      allowed: true,
      counts: { item: 1_000, recipient: 1_000 },
    });
  });

  it('skips only the cap that is 0 and still enforces the other', () => {
    const noItemCap = { maxWakesPerItem: 0, maxWakesPerRecipient: 2 };
    expect(wakeBudgetDecision({ item: 500, recipient: 1 }, noItemCap).allowed).toBe(true);
    const refused = wakeBudgetDecision({ item: 500, recipient: 2 }, noItemCap);
    expect(refused.allowed === false && refused.scope).toBe('recipient');
    const noRecipientCap = { maxWakesPerItem: 2, maxWakesPerRecipient: 0 };
    expect(wakeBudgetDecision({ item: 1, recipient: 500 }, noRecipientCap).allowed).toBe(true);
    const itemRefused = wakeBudgetDecision({ item: 2, recipient: 500 }, noRecipientCap);
    expect(itemRefused.allowed === false && itemRefused.scope).toBe('item');
  });
});

describe('windowStartId', () => {
  it('is the lowest id of the instant one window ago', () => {
    const now = Date.UTC(2026, 10, 29, 12, 0, 0);
    const id = windowStartId(now, 24);
    expect(id).toHaveLength(26);
    expect(decodeTime(id)).toBe(now - 24 * HOUR_MS);
    expect(id.slice(10)).toBe('0'.repeat(16));
  });

  it('sorts an id from inside the window above it and one from before it below', () => {
    const now = Date.UTC(2026, 10, 29, 12, 0, 0);
    const start = windowStartId(now, 1);
    const inside = windowStartId(now - HOUR_MS + 1, 0);
    const before = windowStartId(now - HOUR_MS - 1, 0);
    expect(inside > start).toBe(true);
    expect(before < start).toBe(true);
  });
});
