import { render } from '@testing-library/react';
import { MessageText } from './MessageText';

function body(text: string): HTMLElement {
  const { container } = render(<MessageText text={text} />);
  return container;
}

describe('MessageText', () => {
  it('renders plain text in one paragraph', () => {
    const root = body('hello there');
    expect(root.querySelectorAll('p')).toHaveLength(1);
    expect(root.querySelector('p')).toHaveTextContent('hello there');
    expect(root.querySelector('code')).toBeNull();
  });

  it('wraps inline code and keeps the surrounding text', () => {
    const root = body('run `npm test` now');
    expect(root.querySelector('code.turn-code-inline')).toHaveTextContent('npm test');
    expect(root.querySelector('p')).toHaveTextContent('run npm test now');
  });

  it('renders a fenced block as pre > code without the fence lines', () => {
    const root = body('before\n```ts\nconst a = 1;\nconst b = 2;\n```\nafter');
    const block = root.querySelector('pre.turn-code > code');
    expect(block?.textContent).toBe('const a = 1;\nconst b = 2;');
    const paragraphs = Array.from(root.querySelectorAll('p')).map((p) => p.textContent);
    expect(paragraphs).toEqual(['before', 'after']);
  });

  it('does not treat inline backticks inside a fence as markup', () => {
    const root = body('```\nuse `x` here\n```');
    expect(root.querySelector('pre')?.textContent).toBe('use `x` here');
    expect(root.querySelector('code.turn-code-inline')).toBeNull();
  });

  it('leaves an unclosed fence and lone backticks as text', () => {
    const root = body('```not closed and a ` lone tick');
    expect(root.querySelector('pre')).toBeNull();
    expect(root.querySelector('p')).toHaveTextContent('```not closed and a ` lone tick');
  });

  it('never renders HTML from the text', () => {
    const root = body('<b>bold</b>');
    expect(root.querySelector('b')).toBeNull();
    expect(root.querySelector('p')).toHaveTextContent('<b>bold</b>');
  });
});
