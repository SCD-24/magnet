import { describe, expect, it } from 'vitest';
import { cleanHead, cleanTail, cleanText } from './plan-run-text.js';

describe('VM text for jsonb', () => {
  it('removes NUL and replaces a lone surrogate', () => {
    expect(cleanText('a\0b\ud800c')).toBe('ab�c');
  });

  it('keeps a whole emoji and never starts or ends on half of one', () => {
    expect(cleanTail('x😀', 1)).toBe('');
    expect(cleanTail('x😀', 2)).toBe('😀');
    expect(cleanHead('😀x', 1)).toBe('');
    expect(cleanHead('😀x', 2)).toBe('😀');
  });

  it('produces text JSON.stringify and JSON.parse round-trip as the same string', () => {
    const text = cleanTail(`\0${'😀'.repeat(5)}`, 7);
    expect(JSON.parse(JSON.stringify(text))).toBe(text);
    expect(() => encodeURIComponent(text)).not.toThrow();
  });
});
