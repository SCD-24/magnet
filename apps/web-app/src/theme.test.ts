import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const css = readFileSync(join(__dirname, 'theme.css'), 'utf8');

/** Custom properties in a declaration block, comments removed. */
function customProps(block: string): Record<string, string> {
  const props: Record<string, string> = {};
  const stripped = block.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const match of stripped.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
    const name = match[1];
    const value = match[2];
    if (name && value) props[name] = value.trim();
  }
  return props;
}

describe('theme.css', () => {
  it('contains no external URLs', () => {
    expect(css).not.toMatch(/https?:\/\//i);
    expect(css).not.toMatch(/url\s*\(\s*['"]?\/\//i);
    expect(css).not.toMatch(/fonts\.googleapis\.com|fonts\.gstatic\.com/);
  });

  it('mirrors dark tokens for OS dark mode unless light is pinned', () => {
    const explicit = css.match(/:root\[data-theme='dark'\]\s*\{([^}]+)\}/)?.[1] ?? '';
    const media = css.match(/@media \(prefers-color-scheme: dark\)\s*\{([\s\S]*)\}\s*$/)?.[1] ?? '';
    expect(media).toContain(":root:not([data-theme='light'])");
    expect(explicit).toContain('color-scheme: dark');
    expect(media).toContain('color-scheme: dark');
    expect(customProps(media)).toEqual(customProps(explicit));
    expect(customProps(explicit)['--color-bg']).toBe('#0f0e1d');
  });
});
