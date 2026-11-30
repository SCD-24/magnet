import { describe, expect, it } from 'vitest';
import { withCancelled } from './cancelled-context.js';
import type { TranscriptTurn } from './room-transcript.js';

const turn = (text: string, createdAt: string): TranscriptTurn => ({
  role: 'user',
  text,
  createdAt,
});

describe('withCancelled', () => {
  const summary = turn('summary', '2026-01-01T00:00:10.000Z');
  const turns = [summary, turn('after', '2026-01-01T00:00:20.000Z')];

  it('keeps a message sent before the summary, which the summary does not cover', () => {
    const lost = turn('failed before', '2026-01-01T00:00:05.000Z');
    const out = withCancelled(turns, { messages: [], beforeSummary: [lost] });
    expect(out.map((t) => t.text)).toEqual(['failed before', 'summary', 'after']);
  });

  it('still leaves out a message older than the history window', () => {
    const old = turn('old', '2026-01-01T00:00:05.000Z');
    const out = withCancelled(turns, { messages: [old, turn('new', '2026-01-01T00:00:15.000Z')] });
    expect(out.map((t) => t.text)).toEqual(['summary', 'new', 'after']);
  });
});
