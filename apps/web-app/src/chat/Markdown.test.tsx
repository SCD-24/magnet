import { fireEvent, render } from '@testing-library/react';
import hostile from '../../../../packages/api-contract/fixtures/agent-messages/history-item-hostile.json';
import { SettingsOpenerProvider } from '../settingsOpener';
import { Markdown } from './Markdown';

function renderMd(text: string): HTMLElement {
  return render(<Markdown text={text} />).container;
}

describe('Markdown', () => {
  it('maps headings to h3-h6 so page h1/h2 stay app chrome', () => {
    const root = renderMd('# one\n\n## two\n\n### three\n\n#### four\n\n###### six');
    expect(root.querySelector('h1, h2')).toBeNull();
    expect(root.querySelector('h3')).toHaveTextContent('one');
    expect(root.querySelector('h4')).toHaveTextContent('two');
    expect(root.querySelector('h5')).toHaveTextContent('three');
    expect(Array.from(root.querySelectorAll('h6')).map((h) => h.textContent)).toEqual([
      'four',
      'six',
    ]);
  });

  it('renders nested and ordered lists', () => {
    const root = renderMd('- a\n  - b\n- c\n\n1. first\n2. second');
    expect(root.querySelector('ul > li > ul > li')).toHaveTextContent('b');
    expect(root.querySelectorAll('ol > li')).toHaveLength(2);
  });

  it('renders task lists with disabled checkboxes read as done or not done', () => {
    const root = renderMd('- [x] shipped\n- [ ] pending');
    const boxes = root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    expect(boxes).toHaveLength(2);
    boxes.forEach((box) => expect(box).toBeDisabled());
    expect(boxes[0].checked).toBe(true);
    expect(boxes[1].checked).toBe(false);
    const items = root.querySelectorAll('li');
    expect(items[0]).toHaveTextContent('Done: shipped');
    expect(items[1]).toHaveTextContent('Not done: pending');
  });

  it('renders bold, italic and strikethrough', () => {
    const root = renderMd('**b** *i* ~~s~~');
    expect(root.querySelector('strong')).toHaveTextContent('b');
    expect(root.querySelector('em')).toHaveTextContent('i');
    expect(root.querySelector('del')).toHaveTextContent('s');
  });

  it('renders blockquote, hr and inline code', () => {
    const root = renderMd('> quoted\n\n---\n\nrun `npm test` now');
    expect(root.querySelector('blockquote')).toHaveTextContent('quoted');
    expect(root.querySelector('hr')).not.toBeNull();
    expect(root.querySelector('code.turn-code-inline')).toHaveTextContent('npm test');
  });

  it('renders a table with a header in a focusable labelled scroll region', () => {
    const root = renderMd('| a | b |\n|---|---|\n| 1 | 2 |');
    const region = root.querySelector('[role="region"]');
    expect(region).toHaveAttribute('aria-label', 'Table');
    expect(region).toHaveAttribute('tabindex', '0');
    expect(region?.querySelectorAll('thead th')).toHaveLength(2);
    expect(region?.querySelectorAll('tbody td')).toHaveLength(2);
  });

  it('renders fenced code with a language, without trailing newline', () => {
    const root = renderMd('```ts\nconst a = 1;\n```');
    expect(root.querySelector('.code-block-lang')).toHaveTextContent('ts');
    expect(root.querySelector('pre.turn-code > code')?.textContent).toBe('const a = 1;');
    expect(root.querySelector('button')).toHaveAccessibleName('Copy ts code');
  });

  it('renders fenced code without a language as text', () => {
    const root = renderMd('```\nls -la\n```');
    expect(root.querySelector('.code-block-lang')).toHaveTextContent('text');
    expect(root.querySelector('pre.turn-code > code')?.textContent).toBe('ls -la');
    expect(root.querySelector('button')).toHaveAccessibleName('Copy code');
  });

  it('opens http, https and mailto links in a new tab, noting it for screen readers', () => {
    const root = renderMd('[a](http://x.test) [b](https://x.test/p) [c](mailto:a@x.test)');
    const links = root.querySelectorAll('a');
    expect(links).toHaveLength(3);
    links.forEach((link) => {
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', 'noopener noreferrer nofollow');
      expect(link).toHaveTextContent('(opens in a new tab)');
    });
  });

  it('renders javascript:, data: and relative links as plain text', () => {
    const root = renderMd(
      '[j](javascript:alert(1)) [d](data:text/html,hi) [r](/relative) [p](page.html)',
    );
    expect(root.querySelector('a')).toBeNull();
    expect(root).toHaveTextContent('j d r p');
  });

  it('renders a /settings link as an in-app link that opens Settings at its row', () => {
    const open = jest.fn();
    const { container } = render(
      <SettingsOpenerProvider value={open}>
        <Markdown text="I can't search the web yet. [Add a search key in Settings](/settings#web-search)." />
      </SettingsOpenerProvider>,
    );
    const link = container.querySelector('a') as HTMLAnchorElement;
    expect(link).toHaveAttribute('href', '/settings#web-search');
    expect(link).not.toHaveAttribute('target');
    expect(fireEvent.click(link)).toBe(false);
    expect(open).toHaveBeenCalledWith({ tab: 'account', row: 'web-search' });
    expect(fireEvent.click(link, { ctrlKey: true })).toBe(true);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('keeps a /settings link as a plain link outside the app', () => {
    const root = renderMd('[Settings](/settings#web-search)');
    expect(root.querySelector('a')).toHaveAttribute('href', '/settings#web-search');
  });

  it('never loads an image: it becomes an Image: link', () => {
    const root = renderMd('![diagram](https://img.test/a.png) ![](https://track.test/p.gif)');
    expect(root.querySelector('img')).toBeNull();
    const links = root.querySelectorAll('a');
    expect(links[0]).toHaveTextContent('Image: diagram');
    expect(links[0]).toHaveAttribute('href', 'https://img.test/a.png');
    expect(links[1]).toHaveTextContent('Image: track.test');
  });

  it('shows an image with an unsafe URL as text, not a link', () => {
    const root = renderMd('![pixel](data:image/gif;base64,AAAA)');
    expect(root.querySelector('img, a')).toBeNull();
    expect(root).toHaveTextContent('Image: pixel');
  });

  it('hostile input renders as text', () => {
    const root = renderMd(
      `${hostile.text}\n\n<iframe src="https://evil.test"></iframe>\n\n<a href="javascript:alert(1)">go</a>`,
    );
    expect(root.querySelector('script, img, iframe')).toBeNull();
    expect(root.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(root).toHaveTextContent('<script>alert(1)</script>');
    expect(root).toHaveTextContent('<iframe src="https://evil.test"></iframe>');
    expect(root).toHaveTextContent('<a href="javascript:alert(1)">go</a>');
  });
});
