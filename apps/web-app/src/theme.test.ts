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

  it('defines the layout tokens of the mobile drawer and tablet rail in the light block only', () => {
    const light = css.match(/:root\s*\{([^}]+)\}/)?.[1] ?? '';
    const layout = customProps(light);
    expect(layout['--tap-target-size']).toBe('44px');
    expect(layout['--rail-width-icon']).toBe('64px');
    expect(layout['--drawer-width']).toBe('min(85vw, 320px)');
    expect(layout['--avatar-size-header']).toBe('28px');
    expect(layout['--motion-med']).toBe('200ms');
    expect(layout['--color-scrim']).toBeDefined();
    const dark = css.slice(css.indexOf(":root[data-theme='dark']"));
    for (const name of ['--tap-target-size', '--rail-width-icon', '--drawer-width']) {
      expect(dark).not.toContain(name);
    }
  });

  it('defines control tokens and a theme-specific chevron', () => {
    const light = customProps(css.match(/:root\s*\{([^}]+)\}/)?.[1] ?? '');
    const dark = customProps(css.match(/:root\[data-theme='dark'\]\s*\{([^}]+)\}/)?.[1] ?? '');
    expect(light['--control-height']).toBe('36px');
    expect(light['--control-height-sm']).toBe('28px');
    expect(light['--control-height-touch']).toBe('44px');
    expect(light['--control-icon-size']).toBe('32px');
    expect(light['--icon-size-chevron']).toBe('16px');
    expect(light['--icon-size-button']).toBe('18px');
    expect(light['--agent-panel-padding']).toBe('20px');
    expect(light['--opacity-disabled']).toBe('0.4');
    expect(light['--icon-chevron']).toContain('data:image/svg+xml');
    expect(dark['--icon-chevron']).toContain('data:image/svg+xml');
    expect(dark['--icon-chevron']).not.toBe(light['--icon-chevron']);
  });
});
