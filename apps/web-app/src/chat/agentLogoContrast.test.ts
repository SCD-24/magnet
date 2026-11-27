import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const css = readFileSync(join(__dirname, '..', 'theme.css'), 'utf8');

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

function channel(hex: string, offset: number): number {
  const v = parseInt(hex.slice(offset, offset + 2), 16) / 255;
  return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

function contrast(a: string, b: string): number {
  const la = 0.2126 * channel(a, 1) + 0.7152 * channel(a, 3) + 0.0722 * channel(a, 5);
  const lb = 0.2126 * channel(b, 1) + 0.7152 * channel(b, 3) + 0.0722 * channel(b, 5);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

const themes = {
  light: customProps(css.match(/:root\s*\{([^}]+)\}/)?.[1] ?? ''),
  dark: customProps(css.match(/:root\[data-theme='dark'\]\s*\{([^}]+)\}/)?.[1] ?? ''),
};

const NON_TEXT_MIN = 3;
const variants = [
  'architect',
  'design',
  'dev',
  'qa',
  'pm',
  'neutral-a',
  'neutral-b',
  'neutral-c',
] as const;
/** Page backgrounds a mark sits on: the rail, and the new-agent card at rest, hover and picked. */
const pages = ['--color-bg', '--color-surface', '--color-surface-2', '--color-accent-soft'];

/** The colours one logo paints with: the role colour per colour scheme, and its white. */
function readLogo(variant: string) {
  const svg = readFileSync(
    join(__dirname, '..', '..', 'public', 'brand', `logo-agent-${variant}.svg`),
    'utf8',
  );
  const find = (pattern: RegExp, what: string): string => {
    const found = svg.match(pattern)?.[1];
    if (!found) throw new Error(`${variant}: ${what} not found`);
    return found;
  };
  const strong = find(/<svg[^>]*\scolor="(#[0-9a-f]{6})"/, 'strong role colour');
  const light = find(
    /prefers-color-scheme: dark[\s\S]*?svg\s*\{\s*color: (#[0-9a-f]{6})/,
    'dark-scheme role colour',
  );
  const root = new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement;
  const whiteParts = [...root.querySelectorAll('rect:not([fill="currentColor"])')];
  const whites = new Set(whiteParts.map((part) => part.getAttribute('fill') ?? ''));
  const [white] = whites;
  if (!white || whites.size !== 1) throw new Error(`${variant}: expected one white fill`);
  return { root, strong, light, white, whiteParts };
}

describe('agent logos', () => {
  describe.each(variants)('%s', (variant) => {
    const { root, strong, light, white, whiteParts } = readLogo(variant);
    const arches = [...root.querySelectorAll('path')].map((arch) => arch.getAttribute('stroke'));

    it('has no tile, and outlines the white tips and eyes in the role colour', () => {
      expect(root.querySelector('rect[width="192"]')).toBeNull();
      expect(arches).toEqual(['currentColor', 'currentColor']);
      expect(whiteParts).toHaveLength(2 + 2);
      for (const part of whiteParts) {
        expect(part.getAttribute('stroke')).toBe('currentColor');
        expect(part.getAttribute('paint-order')).toBe('stroke');
      }
    });

    it('white has >=3:1 against its strong outline on a light page', () => {
      expect(contrast(white, strong)).toBeGreaterThanOrEqual(NON_TEXT_MIN);
    });

    it.each(pages)('strong has >=3:1 against the light %s', (page) => {
      expect(contrast(strong, themes.light[page] as string)).toBeGreaterThanOrEqual(NON_TEXT_MIN);
    });

    it.each(pages)('light tint and white have >=3:1 against the dark %s', (page) => {
      const bg = themes.dark[page] as string;
      expect(contrast(light, bg)).toBeGreaterThanOrEqual(NON_TEXT_MIN);
      expect(contrast(white, bg)).toBeGreaterThanOrEqual(NON_TEXT_MIN);
    });
  });
});
