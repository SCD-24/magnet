import { describe, expect, it } from 'vitest';
import { stripQuotedText } from './room-routing-text.js';

describe('stripQuotedText', () => {
  it('blanks fenced code blocks of backticks and tildes, fence lines included', () => {
    const text = 'a\n```ts\n@x\n```\nb\n~~~~\n@y\n~~~~\nc';
    expect(stripQuotedText(text)).toBe('a\n\n\n\nb\n\n\n\nc');
  });

  it('closes a fence only with the same character and at least the same length', () => {
    const text = '````\n```\n~~~\n@x\n````\n@y';
    expect(stripQuotedText(text)).toBe('\n\n\n\n\n@y');
  });

  it('blanks an unterminated fence to the end of the text', () => {
    expect(stripQuotedText('ok\n```\n@x\n\n@y')).toBe('ok\n\n\n\n');
  });

  it('replaces inline code spans with a space and keeps the text around them', () => {
    expect(stripQuotedText('ask `@x` or ``a ` @y`` then`z`@w')).toBe('ask   or   then @w');
  });

  it('reads a backtick line with a closing backtick as inline code, not a fence', () => {
    expect(stripQuotedText('```@x```\n@y')).toBe(' \n@y');
  });

  it('leaves an unmatched backtick alone', () => {
    expect(stripQuotedText('a ` @x')).toBe('a ` @x');
  });

  it.each(['- ', '1. ', '* ', '  2) '])('opens a fence after the list marker %j', (marker) => {
    expect(stripQuotedText(`${marker}\`\`\`bash\n@x\n\`\`\`\n@lead done`)).toBe('\n\n\n@lead done');
  });

  it('blanks a fence on its own indented line under a list item', () => {
    expect(stripQuotedText('- step\n  ```\n  @x\n  ```\n@lead')).toBe('- step\n\n\n\n@lead');
  });

  it('keeps a plain list line that starts with a mention', () => {
    expect(stripQuotedText('- @a please check\n1. @b too')).toBe('- @a please check\n1. @b too');
  });

  it('blanks block-quote lines, indented or not, and keeps the rest', () => {
    expect(stripQuotedText('> @x said\n  >> @y\n@z > ok')).toBe('\n\n@z > ok');
  });
});
