import { describe, expect, it } from 'vitest';
import { escapeMarkup, MAX_TOOL_RESULT_CHARS } from './markup.js';

describe('escapeMarkup', () => {
  it('escapes ampersand, less-than and greater-than', () => {
    expect(escapeMarkup('&')).toBe('&amp;');
    expect(escapeMarkup('<')).toBe('&lt;');
    expect(escapeMarkup('>')).toBe('&gt;');
  });

  it('escapes the ampersand first so added entities are not re-escaped', () => {
    expect(escapeMarkup('<')).not.toBe('&amp;lt;');
    expect(escapeMarkup('</a>&')).toBe('&lt;/a&gt;&amp;');
  });

  it('leaves text without markup characters unchanged', () => {
    expect(escapeMarkup('plain "text" 42')).toBe('plain "text" 42');
  });
});

describe('MAX_TOOL_RESULT_CHARS', () => {
  it('is the 8000 character tool result cap', () => {
    expect(MAX_TOOL_RESULT_CHARS).toBe(8000);
  });
});
