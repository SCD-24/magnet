import { describe, expect, it } from 'vitest';
import { escapeMarkup } from '@magnet/runtime-contracts';
import {
  authorOf,
  buildPage,
  fitPage,
  ROOMS_PAGE_MAX_BYTES,
  ROOMS_TURN_MAX_BYTES,
  ROOMS_TURN_TRUNCATED_MARK,
  truncateTurn,
} from './page.js';
import type { TurnRow } from './page.js';

const row = (id: string, content = 'x', over: Partial<TurnRow> = {}): TurnRow => ({
  ...{ id, agent_id: null, role: 'user', content },
  created_at: new Date('2026-01-01T00:00:00Z'),
  ...over,
});

describe('rooms page shaping', () => {
  it('truncates on a character boundary and marks the cut', () => {
    expect(truncateTurn('short')).toBe('short');
    const cut = truncateTurn('é'.repeat(ROOMS_TURN_MAX_BYTES));
    expect(cut.endsWith(ROOMS_TURN_TRUNCATED_MARK)).toBe(true);
    expect(cut).not.toContain('�');
  });

  it('keeps at most limit rows and reports older ones, newest row always kept', () => {
    const rows = ['c', 'b', 'a'].map((id) => row(id));
    expect(fitPage(rows, 2)).toEqual({ kept: rows.slice(0, 2), older: true });
    expect(fitPage(rows, 3).older).toBe(false);
    const big = Array.from({ length: 10 }, (_, i) =>
      row(`r${i}`, 'y'.repeat(ROOMS_TURN_MAX_BYTES)),
    );
    const fit = fitPage(big, 10);
    expect(fit.kept.length).toBeGreaterThan(0);
    expect(fit.kept.length).toBeLessThan(10);
    expect(fit.older).toBe(true);
    expect(JSON.stringify(buildPage(fit.kept, true, new Map())).length).toBeLessThan(
      ROOMS_PAGE_MAX_BYTES + 200,
    );
  });

  it('sizes a page as escaped, platform markers included', () => {
    const marked = '[platform]'.repeat(ROOMS_TURN_MAX_BYTES / '[platform]'.length);
    const rows = Array.from({ length: 10 }, (_, i) => row(`r${i}`, marked));
    const page = buildPage(fitPage(rows, 10).kept, true, new Map());
    expect(escapeMarkup(JSON.stringify(page.messages)).length).toBeLessThan(
      ROOMS_PAGE_MAX_BYTES + 200,
    );
  });

  it('builds oldest first with the cursor of the oldest kept row', () => {
    const page = buildPage([row('c'), row('b')], true, new Map());
    expect(page.messages.map((m) => m.id)).toEqual(['b', 'c']);
    expect(page.before).toBe('b');
    expect(buildPage([row('a')], false, new Map())).not.toHaveProperty('before');
  });

  it('names authors with fallbacks', () => {
    const handles = new Map([['A1', '@bot']]);
    const agent = (agent_id: string | null) => row('m', 'x', { role: 'agent', agent_id });
    expect(authorOf(row('m'), handles)).toBe('user');
    expect(authorOf(agent('A1'), handles)).toBe('@bot');
    expect(authorOf(agent('A2'), handles)).toBe('agent:A2');
    expect(authorOf(agent(null), handles)).toBe('unknown');
  });
});
